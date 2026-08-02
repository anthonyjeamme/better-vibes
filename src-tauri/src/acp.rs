//! Client ACP (Agent Client Protocol).
//!
//! JSON-RPC 2.0 en lignes délimitées sur stdin/stdout, l'agent tourne comme
//! sous-processus. Trois sens de circulation :
//!   - client → agent : `initialize`, `session/new`, `session/prompt`…
//!   - agent → client : `fs/read_text_file`, `session/request_permission`…
//!   - notifications  : `session/update`, retransmises telles quelles à l'UI.
//!
//! Le tour de prompt n'est **pas** bloquant côté commande : il part dans un
//! fil et sa fin arrive à l'UI par l'évènement `acp://turn-end`. Sinon la
//! commande resterait ouverte plusieurs minutes.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

type Pending = Arc<Mutex<HashMap<i64, SyncSender<Result<Value, Value>>>>>;

pub struct Agent {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    next_id: Arc<AtomicI64>,
    pending: Pending,
    pub session_id: String,
    /// Texte de l'agent accumulé sur le tour en cours.
    /// Permet de rendre un tour **auto-suffisant** : sa fin transporte ce qui a
    /// été dit, sans que l'interface ait à le reconstituer.
    turn_text: Arc<Mutex<String>>,
    /// Dossier de la session, pour savoir si une demande de démarrage porte
    /// sur la même chose.
    pub cwd: String,
    /// Le projet dont la session parle.
    #[allow(dead_code)]
    pub project_id: String,
    /// Réponses d'ouverture, rendues telles quelles si on redemande la session.
    pub info: Value,
}

/// Un agent **par conversation**.
///
/// Une conversation part de plusieurs endroits et reste locale (charte §2) :
/// elle est donc multi-session par nature. Et comme elle ne détient rien en
/// exclusivité — la session se recharge par `session/load` —, un processus
/// agent est un **cache, pas la vérité**. On peut les faire naître à la demande
/// et mourir sans rien perdre.
#[derive(Default)]
pub struct AcpState(pub Mutex<HashMap<String, Agent>>);

/// Identifiants de session, **par conversation**. Vit dans la config de l'app :
/// ce n'est pas de l'état de travail, c'est un pointeur vers une session de
/// l'agent. C'est lui qui supprime le `--resume` : une colonne rouvre la
/// sienne toute seule.
fn sessions_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("sessions.json"))
}

/// Une entrée peut être l'ancienne forme — une simple chaîne — ou la nouvelle,
/// qui dit aussi **à quoi sert** la session.
fn entry_id(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Object(_) => v.get("id").and_then(Value::as_str).map(str::to_string),
        _ => None,
    }
}

fn remembered_session(app: &AppHandle, key: &str) -> Option<String> {
    let raw = std::fs::read_to_string(sessions_file(app)?).ok()?;
    entry_id(serde_json::from_str::<Value>(&raw).ok()?.get(key)?)
}

fn remember_session(app: &AppHandle, key: &str, session_id: &str, kind: &str) {
    let Some(path) = sessions_file(app) else { return };
    let mut map = std::fs::read_to_string(&path)
        .ok()
        .and_then(|r| serde_json::from_str::<Value>(&r).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = map.as_object_mut() {
        obj.insert(key.to_string(), json!({ "id": session_id, "kind": kind }));
    }
    let _ = std::fs::write(&path, map.to_string());
}

/// À quoi sert chaque session qu'on a ouverte, par identifiant.
///
/// C'est ce qui permet de ne pas proposer un fil d'exécution de tâche comme
/// s'il s'agissait d'une conversation : il n'a pas d'interlocuteur, on n'y
/// revient pas, et le voir dans la liste de reprise n'aide personne.
pub fn session_kinds(app: &AppHandle) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Some(path) = sessions_file(app) else {
        return out;
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return out;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
        return out;
    };
    for v in map.values() {
        if let Some(id) = entry_id(v) {
            let kind = v
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("conversation");
            out.insert(id, kind.to_string());
        }
    }
    out
}

fn forget_session(app: &AppHandle, key: &str) {
    let Some(path) = sessions_file(app) else { return };
    let mut map = std::fs::read_to_string(&path)
        .ok()
        .and_then(|r| serde_json::from_str::<Value>(&r).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = map.as_object_mut() {
        obj.remove(key);
    }
    let _ = std::fs::write(&path, map.to_string());
}

/// Le script de l'adaptateur.
///
/// **Les ressources d'abord.** Une application installée n'a pas de
/// `node_modules` à côté d'elle : l'adaptateur part avec elle, dans ses
/// ressources. On ne l'a découvert qu'en installant pour de bon — en
/// développement, la remontée depuis le dossier courant le trouvait toujours,
/// et l'absence ne se voyait pas.
///
/// La remontée reste, en second, parce qu'elle sert en développement : elle
/// prend ce qui est installé dans le dépôt plutôt qu'une copie figée.
fn agent_script(app: &AppHandle) -> Option<PathBuf> {
    let rel = Path::new("node_modules")
        .join("@agentclientprotocol")
        .join("claude-agent-acp")
        .join("dist")
        .join("index.js");

    if let Ok(res) = app.path().resource_dir() {
        let bundled = res.join("vendor").join(&rel);
        if bundled.is_file() {
            return Some(bundled);
        }
    }

    let mut dir = std::env::current_dir().ok()?;
    loop {
        let candidate = dir.join(&rel);
        if candidate.is_file() {
            return Some(candidate);
        }
        if !dir.pop() {
            return None;
        }
    }
}

/// Le moteur : l'exécutable de Claude Code installé sur la machine.
///
/// **On ne l'embarque pas.** Le SDK le publie en dépendance optionnelle par
/// plateforme et il pèse 253 Mo — un quart de gigaoctet dans chaque
/// installateur, et à chaque mise à jour, pour un binaire que l'utilisateur a
/// déjà. L'adaptateur accepte qu'on lui en désigne un autre par
/// `CLAUDE_CODE_EXECUTABLE` : c'est ce qu'on fait.
///
/// Conséquence assumée : better-vibes **exige Claude Code installé**. C'est
/// honnête — c'est un poste de travail par-dessus lui, pas un remplaçant — et
/// l'absence se dit clairement plutôt que de se manifester par un plantage.
pub(crate) fn claude_exe() -> Option<PathBuf> {
    // Ce que l'utilisateur a décidé passe avant tout ce qu'on pourrait trouver.
    if let Some(set) = std::env::var_os("CLAUDE_CODE_EXECUTABLE") {
        let p = PathBuf::from(set);
        if p.is_file() {
            return Some(p);
        }
    }

    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);

    let name = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(h) = &home {
        // L'emplacement de l'installateur natif, sur les trois systèmes.
        candidates.push(h.join(".local").join("bin").join(name));
        if cfg!(windows) {
            candidates.push(h.join("AppData").join("Local").join("Programs").join("claude").join(name));
        }
    }
    if !cfg!(windows) {
        candidates.push(PathBuf::from("/usr/local/bin/claude"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/claude"));
    }

    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }

    // En dernier, le PATH — mais **le vrai fichier**, pas une passerelle `.cmd`
    // que le SDK ne saurait pas lancer.
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

/// Ce qu'on dit quand il manque. Une phrase, et quoi faire.
const NO_CLAUDE: &str = "Claude Code is not installed on this machine. Install it from claude.com/download, then restart better-vibes.";

/// L'autre prérequis, et le seul dont l'absence ne se disait pas.
///
/// L'adaptateur ACP est du JavaScript : il faut Node pour l'exécuter. Sans lui,
/// tout ce qu'on affichait était « lancement de l'agent impossible : program
/// not found » — en français dans une interface anglaise, sans nommer ce qui
/// manque ni ce qu'il faut faire. C'est le premier écran de quelqu'un qui vient
/// d'installer, et c'est là qu'il abandonne.
const NO_NODE: &str =
    "Node is not installed on this machine. The ACP adapter runs on it. Install it from nodejs.org, then restart better-vibes.";

/// Traduit l'échec de lancement en quelque chose d'actionnable.
///
/// `NotFound` sur `node` ne veut dire qu'une chose, et elle est réparable en
/// une minute : autant la nommer plutôt que de rendre l'erreur du système.
fn spawn_failed(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        NO_NODE.to_string()
    } else {
        format!("could not start the agent: {e}")
    }
}

fn write_msg(stdin: &Arc<Mutex<ChildStdin>>, msg: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut guard = stdin.lock().unwrap();
    guard
        .write_all(line.as_bytes())
        .and_then(|_| guard.flush())
        .map_err(|e| e.to_string())
}

impl Agent {
    fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        self.pending.lock().unwrap().insert(id, tx);

        write_msg(
            &self.stdin,
            &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;

        match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("no answer from the agent for `{method}`"))
            }
        }
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        write_msg(
            &self.stdin,
            &json!({ "jsonrpc": "2.0", "method": method, "params": params }),
        )
    }
}

/// Boucle de lecture : un fil dédié, une ligne = un message.
fn spawn_reader(
    app: AppHandle,
    project_id: String,
    key: String,
    reader: impl BufRead + Send + 'static,
    pending: Pending,
    stdin: Arc<Mutex<ChildStdin>>,
    turn_text: Arc<Mutex<String>>,
) {
    std::thread::spawn(move || {
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let line = line.trim().to_string();
            if line.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                log::warn!("[acp] ligne non-JSON : {}", &line[..line.len().min(200)]);
                continue;
            };

            let id = msg.get("id").and_then(Value::as_i64);
            let method = msg.get("method").and_then(Value::as_str).map(str::to_string);

            match (id, method) {
                // requête de l'agent vers nous
                (Some(id), Some(method)) => {
                    handle_agent_request(
                        &app,
                        &project_id,
                        &key,
                        &stdin,
                        id,
                        &method,
                        msg.get("params"),
                    );
                }
                // réponse à l'une de nos requêtes
                (Some(id), None) => {
                    if let Some(tx) = pending.lock().unwrap().remove(&id) {
                        let payload = if let Some(err) = msg.get("error") {
                            Err(err.clone())
                        } else {
                            Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                        };
                        let _ = tx.send(payload);
                    }
                }
                // notification
                (None, Some(method)) => {
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    if params.pointer("/update/sessionUpdate")
                        == Some(&Value::String("agent_message_chunk".into()))
                    {
                        if let Some(t) =
                            params.pointer("/update/content/text").and_then(Value::as_str)
                        {
                            turn_text.lock().unwrap().push_str(t);
                        }
                    }
                    let _ = app.emit(
                        "acp://notification",
                        json!({ "conversation": key, "method": method, "params": params }),
                    );
                }
                _ => {}
            }
        }
        let _ = app.emit("acp://closed", json!({ "conversation": key }));
    });
}

fn reply(stdin: &Arc<Mutex<ChildStdin>>, id: i64, result: Value) {
    let _ = write_msg(stdin, &json!({ "jsonrpc": "2.0", "id": id, "result": result }));
}

fn reply_err(stdin: &Arc<Mutex<ChildStdin>>, id: i64, code: i64, message: &str) {
    let _ = write_msg(
        stdin,
        &json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    );
}

/// Le service déclaré que cette demande essaie de lancer à la main.
///
/// On ne devine pas ce qui « ressemble à un serveur » : on compare à ce que
/// l'utilisateur a lui-même déclaré. La comparaison est donc exacte, et un faux
/// positif coûterait cher — un agent bloqué sur une commande légitime tourne en
/// rond sans comprendre pourquoi.
fn declared_service_in(
    app: &AppHandle,
    project_id: &str,
    params: &Value,
) -> Option<crate::services::Service> {
    let call = params.get("toolCall")?;
    // `rawInput.command` pour l'outil shell ; le titre sert de repli parce que
    // certains agents ne remontent pas l'entrée brute.
    let cmd = call
        .get("rawInput")
        .and_then(|r| r.get("command"))
        .and_then(Value::as_str)
        .or_else(|| call.get("title").and_then(Value::as_str))?;
    let cmd = squash(cmd);

    let store = app.state::<crate::projects::SharedStore>();
    let declared = crate::services::services_read(store, project_id.to_string()).ok()?;
    declared.into_iter().find(|s| {
        let want = squash(&s.command);
        if want.is_empty() {
            return false;
        }
        match s.kind {
            // **Un service se reconnaît en sous-chaîne.** Le tort qu'on prévient
            // est l'occupation du port : `pnpm dev --host` squatte le même 3000
            // que `pnpm dev`, et doit donc passer par le superviseur lui aussi.
            // Ça attrape aussi « cd app && pnpm dev ».
            crate::services::Kind::Service => cmd.contains(&want),
            // **Une tâche se reconnaît à l'identique.** Il n'y a pas de port à
            // squatter, et une variante est une autre commande : intercepter
            // `cargo build --release` pour le rediriger vers `cargo build`
            // lançait autre chose que ce qui était demandé.
            _ => bare(&cmd) == want,
        }
    })
}

/// Espaces normalisés : `pnpm  dev\n` et `pnpm dev` sont la même commande.
fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Retire un `cd quelque/part &&` de tête : c'est du positionnement, pas la
/// commande. Ce qui suit est ce qu'on compare.
fn bare(cmd: &str) -> &str {
    match cmd.split_once("&&") {
        Some((head, tail)) if head.trim_start().starts_with("cd ") => tail.trim(),
        _ => cmd,
    }
}

/// Répondre non, en choisissant l'option de refus que l'agent propose.
///
/// Le protocole ne transporte qu'un identifiant d'option : **un refus ne peut
/// pas porter de message**. C'est pour ça que la règle est écrite dans la
/// situation — le refus l'applique, il ne l'enseigne pas.
fn refuse(stdin: &Arc<Mutex<ChildStdin>>, id: i64, params: &Value) {
    let option = params
        .get("options")
        .and_then(Value::as_array)
        .and_then(|opts| {
            opts.iter().find(|o| {
                o.get("kind")
                    .and_then(Value::as_str)
                    .is_some_and(|k| k.starts_with("reject"))
            })
        })
        .and_then(|o| o.get("optionId"))
        .and_then(Value::as_str)
        .map(str::to_string);

    match option {
        Some(option_id) => reply(
            stdin,
            id,
            json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
        ),
        // Aucune option de refus proposée : on annule, ce que le protocole
        // prévoit toujours.
        None => reply(stdin, id, json!({ "outcome": { "outcome": "cancelled" } })),
    }
}

fn handle_agent_request(
    app: &AppHandle,
    project_id: &str,
    key: &str,
    stdin: &Arc<Mutex<ChildStdin>>,
    id: i64,
    method: &str,
    params: Option<&Value>,
) {
    let params = params.cloned().unwrap_or(Value::Null);

    match method {
        "fs/read_text_file" => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            match std::fs::read_to_string(path) {
                Ok(content) => reply(stdin, id, json!({ "content": content })),
                Err(e) => reply_err(stdin, id, -32000, &format!("cannot read: {e}")),
            }
        }
        "fs/write_text_file" => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            let content = params.get("content").and_then(Value::as_str).unwrap_or("");
            if let Some(parent) = Path::new(path).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match std::fs::write(path, content) {
                Ok(()) => reply(stdin, id, Value::Null),
                Err(e) => reply_err(stdin, id, -32000, &format!("cannot write: {e}")),
            }
        }
        // On ne décide pas à la place de l'humain — sauf pour une règle qu'il a
        // déjà posée : un service déclaré ne se lance pas à la main.
        "session/request_permission" => {
            if let Some(service) = declared_service_in(app, project_id, &params) {
                refuse(stdin, id, &params);
                let _ = app.emit(
                    "acp://redirect",
                    json!({
                        "conversation": key,
                        "serviceId": service.id,
                        "serviceName": service.name,
                    }),
                );
                return;
            }
            let _ = app.emit(
                "acp://permission",
                json!({ "conversation": key, "requestId": id, "params": params }),
            );
        }
        other => {
            log::warn!("[acp] méthode agent non gérée : {other}");
            reply_err(stdin, id, -32601, "method not handled by this client");
        }
    }
}

/// Session **jetable** : on lance un agent, on pose une question, on récupère le
/// texte, on tue. Les analyses ponctuelles n'ont rien à faire dans la
/// conversation de l'utilisateur — et un agent est fongible (charte §1).
///
/// Lecture de fichiers accordée, rien d'autre : une analyse n'a aucune raison
/// d'écrire ni d'exécuter. Toute demande d'autorisation est refusée et
/// journalisée plutôt que silencieusement accordée.
///
/// `label` dit **à quoi sert** cet agent — « découpe », « titre »,
/// « services »… Il n'a pas d'interlocuteur et son fichier de session est
/// effacé en partant : sans ce mot, sa dépense serait à la fois invisible et
/// anonyme. C'est la seule chose que l'appelant sait et que nous ne pouvons
/// pas deviner. Voir `usage`.
pub fn oneshot(
    app: &AppHandle,
    cwd: &str,
    label: &str,
    prompt_text: &str,
    model: Option<&str>,
    timeout: Duration,
) -> Result<String, String> {
    let script = agent_script(app)
        .ok_or_else(|| "ACP adapter not found".to_string())?;

    let engine = claude_exe().ok_or(NO_CLAUDE)?;

    let mut cmd = Command::new("node");
    cmd.arg(&script)
        .env("CLAUDE_CODE_EXECUTABLE", &engine)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = cmd
        .spawn()
        .map_err(spawn_failed)?;
    crate::jobs::adopt(&child);

    let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or("pas de stdin")?));
    let stdout = child.stdout.take().ok_or("pas de stdout")?;
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let collected = Arc::new(Mutex::new(String::new()));

    {
        let pending = pending.clone();
        let collected = collected.clone();
        let stdin = stdin.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let id = msg.get("id").and_then(Value::as_i64);
                let method = msg.get("method").and_then(Value::as_str);

                match (id, method) {
                    (Some(id), Some("fs/read_text_file")) => {
                        let path = msg
                            .pointer("/params/path")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        match std::fs::read_to_string(path) {
                            Ok(c) => reply(&stdin, id, json!({ "content": c })),
                            Err(e) => reply_err(&stdin, id, -32000, &e.to_string()),
                        }
                    }
                    (Some(id), Some(other)) => {
                        log::warn!("[acp oneshot] refus de `{other}` (analyse en lecture seule)");
                        reply(&stdin, id, json!({ "outcome": { "outcome": "cancelled" } }));
                    }
                    (Some(id), None) => {
                        if let Some(tx) = pending.lock().unwrap().remove(&id) {
                            let payload = match msg.get("error") {
                                Some(e) => Err(e.clone()),
                                None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = tx.send(payload);
                        }
                    }
                    (None, Some("session/update")) => {
                        if msg.pointer("/params/update/sessionUpdate")
                            == Some(&Value::String("agent_message_chunk".into()))
                        {
                            if let Some(t) = msg
                                .pointer("/params/update/content/text")
                                .and_then(Value::as_str)
                            {
                                collected.lock().unwrap().push_str(t);
                            }
                        }
                    }
                    _ => {}
                }
            }
        });
    }

    let next_id = AtomicI64::new(1);
    let call = |method: &str, params: Value, wait: Duration| -> Result<Value, String> {
        let id = next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        pending.lock().unwrap().insert(id, tx);
        write_msg(
            &stdin,
            &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;
        match rx.recv_timeout(wait) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err(format!("no answer for `{method}`")),
        }
    };

    // La session jetable laisse pourtant un fichier derrière elle, dans le
    // stockage de Claude Code — et on la retrouvait ensuite dans la liste des
    // conversations à reprendre. On retient son identifiant pour effacer nos
    // propres traces.
    let born = Arc::new(Mutex::new(String::new()));
    let noted = born.clone();

    let run = || -> Result<String, String> {
        call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": { "fs": { "readTextFile": true, "writeTextFile": false } }
            }),
            REQUEST_TIMEOUT,
        )?;
        let session = call("session/new", json!({ "cwd": cwd, "mcpServers": [] }), REQUEST_TIMEOUT)?;
        let session_id = session
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or("pas de sessionId")?
            .to_string();
        *noted.lock().unwrap() = session_id.clone();

        // Le modèle est une ressource à allouer selon la tâche, pas un réglage
        // global. Une extraction de commandes dans des fichiers de config n'a
        // aucune raison de tourner sur le modèle le plus cher.
        if let Some(model) = model {
            let set = call(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": "model",
                    "type": "select",
                    "value": model
                }),
                REQUEST_TIMEOUT,
            );
            if let Err(e) = set {
                // Pas bloquant : on continue sur le modèle par défaut.
                log::warn!("[acp oneshot] choix du modèle `{model}` refusé : {e}");
            }
        }

        call(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt_text }]
            }),
            timeout,
        )?;

        Ok(collected.lock().unwrap().clone())
    };

    let out = run();
    kill_tree(&mut child);

    // Une analyse ponctuelle n'est pas une conversation : elle n'a rien à faire
    // dans ce qu'on propose de reprendre. On efface ce qu'on a créé, jamais
    // autre chose.
    let id = born.lock().unwrap().clone();
    if !id.is_empty() {
        if let Some(dir) = crate::sessions::home() {
            let file = dir
                .join(".claude")
                .join("projects")
                .join(crate::sessions::encode(Path::new(cwd)))
                .join(format!("{id}.jsonl"));
            // **On relève avant d'effacer.** Sinon on supprime la preuve d'une
            // dépense que personne n'a vue passer — c'est le seul travail dont
            // le coût n'a aucun témoin.
            crate::usage::harvest(Path::new(cwd), label, &file);
            let _ = std::fs::remove_file(file);
        }
    }

    out
}

// ------------------------------------------------------------------ commandes

/// Démarre — ou récupère — la session du dossier demandé.
///
/// **Idempotent, et c'est indispensable** : en dev, React monte les composants
/// deux fois. Sans ça on lançait deux agents et le nettoyage du premier
/// montage tuait celui du second. Le verrou est tenu pendant toute la fonction
/// pour sérialiser deux démarrages concurrents.
/// **`async` obligatoire.** Une commande synchrone s'exécute sur le fil
/// principal : lancer node, initialiser le protocole et recharger la session
/// prennent plusieurs secondes, et pendant ce temps **toute** l'interface est
/// gelée. C'est le troisième endroit où ça nous coûte — fenêtre blanche,
/// onglets, et ici.
#[tauri::command]
pub async fn acp_start(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    store: tauri::State<'_, crate::projects::SharedStore>,
    project_id: String,
    conversation: String,
    // « conversation » ou « work » : l'appelant sait ce qu'il ouvre.
    kind: Option<String>,
) -> Result<Value, String> {
    let key = format!("{project_id}/{conversation}");
    let kind = kind.unwrap_or_else(|| "conversation".into());
    let cwd = {
        let guard = store.lock().unwrap();
        guard
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
            .to_string_lossy()
            .to_string()
    };

    let mut guard = state.0.lock().unwrap();

    if let Some(agent) = guard.get_mut(&key) {
        let alive = matches!(agent.child.try_wait(), Ok(None));
        if alive && agent.cwd == cwd {
            return Ok(agent.info.clone());
        }
        // Retirer d'abord, tuer ensuite : la mise à mort dure une demi-seconde
        // et le verrou est celui de *toutes* les conversations. Le tenir
        // pendant ce temps ferait attendre les autres pour un agent périmé.
        let stale = guard.remove(&key).unwrap();
        kill_tree_detached(stale.child);
    }

    let script = agent_script(&app).ok_or_else(|| {
        // Vu pour de vrai après une installation : le message nommait un chemin
        // de `node_modules`, ce qui ne veut rien dire pour quelqu'un qui vient
        // d'installer un exécutable. Ce n'est pas à lui de le réparer.
        "The ACP adapter is missing from this installation. Reinstall better-vibes; if it happens again, report it."
            .to_string()
    })?;

    let engine = claude_exe().ok_or(NO_CLAUDE)?;
    log::info!("[acp] moteur : {}", engine.display());

    let mut cmd = Command::new("node");
    cmd.arg(&script)
        .env("CLAUDE_CODE_EXECUTABLE", &engine)
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd
        .spawn()
        .map_err(spawn_failed)?;
    crate::jobs::adopt(&child);

    let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or("pas de stdin")?));
    let stdout = child.stdout.take().ok_or("pas de stdout")?;
    let stderr = child.stderr.take().ok_or("pas de stderr")?;
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let turn_text = Arc::new(Mutex::new(String::new()));

    spawn_reader(
        app.clone(),
        project_id.to_string(),
        // L'identifiant nu, pas la clé composée : c'est celui que l'interface
        // écoute. Envoyer la clé faisait atterrir tout le flux dans une case
        // que personne ne regardait — on écrivait, rien ne répondait.
        conversation.clone(),
        BufReader::new(stdout),
        pending.clone(),
        stdin.clone(),
        turn_text.clone(),
    );

    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            log::warn!("[acp stderr] {line}");
        }
    });

    let mut agent = Agent {
        child,
        stdin,
        next_id: Arc::new(AtomicI64::new(1)),
        pending,
        session_id: String::new(),
        turn_text,
        cwd: cwd.clone(),
        project_id: project_id.clone(),
        info: Value::Null,
    };

    let init = agent.request(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true },
                "terminal": false
            }
        }),
    )?;

    // Notre superviseur, branché sur la session : l'agent y voit l'état réel
    // des services et peut agir dessus, chaque appel passant par une demande
    // d'autorisation que l'humain tranche.
    let mcp_url = app.state::<crate::mcp::McpServer>().url_for(&project_id, &conversation);
    let mcp = json!([{
        "name": "better-vibes",
        "type": "http",
        "url": mcp_url,
        "headers": []
    }]);

    // Reprendre plutôt que repartir de zéro : fermer une fenêtre ne doit pas
    // effacer une conversation. `session/load` fait partie de la spec, et
    // l'agent retrouve tout son contexte.
    let previous = remembered_session(&app, &key);
    let mut resumed = false;
    let mut session = Value::Null;

    if let Some(id) = previous {
        match agent.request(
            "session/load",
            json!({ "sessionId": id, "cwd": cwd, "mcpServers": mcp }),
        ) {
            Ok(v) => {
                resumed = true;
                // La réponse ne porte pas toujours l'identifiant : on garde le nôtre.
                session = if v.get("sessionId").is_some() {
                    v
                } else {
                    json!({ "sessionId": id, "loaded": v })
                };
            }
            Err(e) => log::warn!("[acp] reprise impossible ({e}), nouvelle session"),
        }
    }

    if !resumed {
        session = agent.request("session/new", json!({ "cwd": cwd, "mcpServers": mcp }))?;
    }
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("l'agent n'a pas renvoyé de sessionId")?
        .to_string();

    remember_session(&app, &key, &session_id, &kind);

    let info = json!({ "initialize": init, "session": session, "resumed": resumed });
    agent.session_id = session_id;
    agent.info = info.clone();
    guard.insert(key, agent);

    Ok(info)
}

/// Le déroulé affiché, conservé entre deux ouvertures.
///
/// `session/load` rend sa mémoire à l'agent, mais ne rejoue pas l'historique en
/// notifications — l'écran resterait vide alors que l'agent se souvient de
/// tout. On garde donc notre propre copie, à côté des logs : c'est de la trace
/// d'exécution, pas de l'état de travail, donc hors de git.
fn transcript_path(
    store: &crate::projects::SharedStore,
    project_id: &str,
    conversation: &str,
) -> Option<PathBuf> {
    let root = store.lock().unwrap().get(project_id)?.path;
    let dir = root.join(".better-vibes").join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let slug: String = conversation
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Some(dir.join(format!("transcript-{slug}.json")))
}

#[tauri::command]
pub fn transcript_read(
    store: tauri::State<'_, crate::projects::SharedStore>,
    project_id: String,
    conversation: String,
) -> Value {
    transcript_path(&store, &project_id, &conversation)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_else(|| json!([]))
}

#[tauri::command]
pub fn transcript_write(
    store: tauri::State<'_, crate::projects::SharedStore>,
    project_id: String,
    conversation: String,
    entries: Value,
) {
    if let Some(p) = transcript_path(&store, &project_id, &conversation) {
        let _ = std::fs::write(p, entries.to_string());
    }
}

/// **`async` obligatoire.** La situation qu'on met en tête de tour interroge
/// l'état réel des services, donc ouvre une connexion par port. Construite sur
/// le fil principal, chaque envoi de message gelait l'interface.
///
/// `bare` envoie le texte **nu**, sans la situation devant. Une commande n'est
/// pas un message au modèle : c'est une instruction au harnais, et il ne la
/// reconnaît que si elle **commence** le message. La situation posée devant la
/// repoussait à la quinzième ligne — elle n'arrivait donc jamais comme une
/// commande, et toutes échouaient en silence, y compris celles que l'agent
/// annonce lui-même. C'est ce qui faisait que `/compact` ne faisait rien.
///
/// C'est le **client** qui tranche : lui seul sait ce que l'agent a annoncé, et
/// refaire ce test ici remettrait la règle en deux exemplaires. Voir
/// `src/lib/commands.ts`.
#[tauri::command]
pub async fn acp_prompt(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    text: String,
    bare: Option<bool>,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let bare = bare.unwrap_or(false);

    // Hors du verrou et hors du fil principal : on prépare, puis on écrit.
    let head = if bare {
        String::new()
    } else {
        let app = app.clone();
        let pid = project_id.clone();
        tauri::async_runtime::spawn_blocking(move || crate::situation::build(&app, &pid))
            .await
            .map_err(|e| format!("situation interrompue : {e}"))?
    };

    let guard = state.0.lock().unwrap();
    let agent = guard
        .get(&key)
        .ok_or("aucune session ouverte pour cette conversation")?;

    let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = sync_channel(1);
    agent.pending.lock().unwrap().insert(id, tx);

    // Nouveau tour, nouveau texte.
    let turn_text = agent.turn_text.clone();
    turn_text.lock().unwrap().clear();

    // La situation part **en tête de chaque tour**, jamais dans le prompt
    // système : elle doit être fraîche, et à cette position elle n'est de toute
    // façon pas mise en cache. C'est ce qui permet de parler par raccourcis —
    // « la tâche », « le service », « ce truc » — sans réexpliquer.
    let text = format!("{head}\n---\n\n{text}");

    write_msg(
        &agent.stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": agent.session_id,
                "prompt": [{ "type": "text", "text": text }]
            }
        }),
    )?;
    drop(guard);

    // Un tour peut durer des minutes : on ne bloque pas la commande.
    let convo = conversation.clone();
    std::thread::spawn(move || {
        let outcome = rx.recv_timeout(Duration::from_secs(60 * 30));
        let said = turn_text.lock().unwrap().clone();
        let payload = match outcome {
            Ok(Ok(v)) => json!({ "ok": true, "result": v, "text": said }),
            Ok(Err(e)) => json!({ "ok": false, "error": e, "text": said }),
            Err(_) => json!({
                "ok": false,
                "error": "turn with no answer (timed out)",
                "text": said
            }),
        };
        let _ = app.emit(
            "acp://turn-end",
            json!({ "conversation": convo, "turn": payload }),
        );
    });

    Ok(())
}

#[tauri::command]
pub fn acp_respond_permission(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    request_id: i64,
    option_id: Option<String>,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let guard = state.0.lock().unwrap();
    let agent = guard
        .get(&key)
        .ok_or("aucune session ouverte pour cette conversation")?;
    let outcome = match option_id {
        Some(id) => json!({ "outcome": "selected", "optionId": id }),
        None => json!({ "outcome": "cancelled" }),
    };
    write_msg(
        &agent.stdin,
        &json!({ "jsonrpc": "2.0", "id": request_id, "result": { "outcome": outcome } }),
    )
}

/// Glisse un message **dans le tour en cours**.
///
/// À ne pas confondre avec un second `session/prompt`, qui empile un tour
/// derrière l'autre — c'est ce qu'on faisait en croyant faire ceci. Le vrai
/// mécanisme est `_session/steering` : le message est livré en priorité `now`,
/// donc il s'insère **entre deux appels d'outils** du tour en cours au lieu
/// d'attendre la fin.
///
/// On demande `idleBehavior: promptRequired`, et c'est le point qui rend la
/// chose sûre : si le tour vient de se terminer entre notre décision et
/// l'arrivée du message, l'adaptateur **refuse** au lieu de démarrer un tour
/// détaché dans notre dos. Il nous rend la main, et l'appelant l'envoie
/// normalement. Sans cette option, on obtiendrait un tour fantôme que personne
/// n'attend.
///
/// Rend `injected` ou `promptRequired` — l'appelant tranche.
#[tauri::command]
pub async fn acp_steer(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    text: String,
) -> Result<Value, String> {
    let key = format!("{project_id}/{conversation}");

    // Écrire sous le verrou, attendre en dehors : le tenir ferait patienter
    // toutes les conversations pour une seule.
    let rx = {
        let guard = state.0.lock().unwrap();
        let agent = guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?;

        let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        agent.pending.lock().unwrap().insert(id, tx);

        write_msg(
            &agent.stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "_session/steering",
                "params": {
                    "sessionId": agent.session_id,
                    "prompt": [{ "type": "text", "text": text }],
                    "_meta": { "steering": { "idleBehavior": "promptRequired" } }
                }
            }),
        )?;
        rx
    };

    match rx.recv_timeout(REQUEST_TIMEOUT) {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("l'agent n'a pas répondu".into()),
    }
}

/// Change une option de session : le modèle, l'effort, le mode.
///
/// L'adaptateur les expose toutes de la même façon — `configOptions` dans la
/// réponse d'ouverture, `session/set_config_option` pour en changer, et un
/// `config_option_update` poussé quand elles bougent. Une seule commande suffit
/// donc pour les trois, et pour celles qui apparaîtront.
///
/// **`async` obligatoire** : c'est une requête à l'agent, on attend sa réponse.
/// Elle rend la liste à jour — c'est l'agent qui décide de ce qui est
/// disponible, pas nous. Changer de modèle peut faire disparaître les niveaux
/// d'effort, par exemple, et lui seul le sait.
#[tauri::command]
pub async fn acp_set_config(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    config_id: String,
    value: String,
) -> Result<Value, String> {
    let key = format!("{project_id}/{conversation}");

    // On écrit sous le verrou, on attend en dehors. Le tenir pendant l'attente
    // ferait patienter **toutes** les conversations pour une seule — c'est le
    // même motif que `acp_prompt`, et la même leçon qu'ailleurs dans ce fichier.
    let rx = {
        let guard = state.0.lock().unwrap();
        let agent = guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?;

        let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        agent.pending.lock().unwrap().insert(id, tx);

        write_msg(
            &agent.stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": {
                    "sessionId": agent.session_id,
                    "configId": config_id,
                    "value": value,
                }
            }),
        )?;
        rx
    };

    match rx.recv_timeout(REQUEST_TIMEOUT) {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("l'agent n'a pas répondu".into()),
    }
}

#[tauri::command]
pub fn acp_cancel(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let guard = state.0.lock().unwrap();
    let agent = guard
        .get(&key)
        .ok_or("aucune session ouverte pour cette conversation")?;
    agent.notify("session/cancel", json!({ "sessionId": agent.session_id }))
}

/// Arrête **une** conversation. Le processus n'est qu'un cache : la session est
/// mémorisée, on la rouvrira sans rien perdre.
#[tauri::command]
pub fn acp_stop(state: tauri::State<'_, AcpState>, project_id: String, conversation: String) {
    let key = format!("{project_id}/{conversation}");
    if let Some(agent) = state.0.lock().unwrap().remove(&key) {
        kill_tree_detached(agent.child);
    }
}

/// Rattache une conversation à une session **déjà existante**.
///
/// On écrit seulement le pointeur : le prochain démarrage fera `session/load`
/// et l'agent retrouvera tout son contexte. C'est ce qui remplace le
/// `claude --resume` — sans jamais toucher au stockage de Claude Code.
#[tauri::command]
pub fn acp_adopt(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    session_id: String,
) {
    let key = format!("{project_id}/{conversation}");
    // Un agent déjà lancé tiendrait l'ancienne session : on le coupe, il
    // renaîtra sur la bonne.
    if let Some(agent) = state.0.lock().unwrap().remove(&key) {
        kill_tree_detached(agent.child);
    }
    // On n'adopte que depuis le sélecteur de reprise, qui ne montre que des
    // conversations : c'en est donc une.
    remember_session(&app, &key, &session_id, "conversation");
}

/// Repartir de zéro sur une conversation.
///
/// L'adaptateur ne comprend pas `/clear` — pour lui c'est du texte. Le vrai
/// équivalent est donc **une nouvelle session** : on tue l'agent et on oublie
/// son identifiant, le prochain démarrage en ouvrira une neuve au lieu de
/// recharger l'ancienne.
#[tauri::command]
pub fn acp_reset(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
) {
    let key = format!("{project_id}/{conversation}");
    if let Some(agent) = state.0.lock().unwrap().remove(&key) {
        kill_tree_detached(agent.child);
    }
    forget_session(&app, &key);
}

/// Appelé à la fermeture de l'application : aucun agent ne lui survit.
pub fn shutdown(state: &AcpState) {
    for (_, mut agent) in state.0.lock().unwrap().drain() {
        kill_tree(&mut agent.child);
    }
}

/// Tuer le processus ne suffit pas : sur Windows les enfants survivent au
/// parent. L'agent Node lance lui-même des sous-processus — sans ça on
/// accumule les orphelins (on en a compté neuf).
/// La même chose, mais **sans faire attendre l'appelant**.
///
/// `taskkill` est un processus qu'on lance et qu'on attend : un demi-quart de
/// seconde, parfois plus. Une commande Tauri non-`async` tourne sur le fil
/// principal, c'est-à-dire la boucle d'événements de la fenêtre — cette
/// attente-là gelait donc *toute* l'application, et fermer un onglet donnait
/// l'impression d'un logiciel qui réfléchit. Personne n'attend le cadavre :
/// l'agent est déjà retiré de la carte, il n'existe plus pour nous.
fn kill_tree_detached(mut child: Child) {
    std::thread::spawn(move || kill_tree(&mut child));
}

fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut kill = Command::new("taskkill");
        kill.args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000);
        let _ = kill.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}
