//! Claude, par ACP (Agent Client Protocol).
//!
//! L'adaptateur `@agentclientprotocol/claude-agent-acp` tourne sous Node et
//! pilote Claude Code ; on lui parle JSON-RPC sur ses tuyaux. Tout ce qui est
//! propre à Claude — les options d'ouverture, l'option « laisser faire », le
//! glissement de message, la façon dont il range ses sessions — reste ici.

pub mod translate;

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::event::{Permission, PermissionKind, PermissionOption, TurnOutcome};
use crate::fsgate::{within, OUTSIDE};
use crate::rpc::{error_text, Incoming, Peer};
use crate::session::{
    Host, Launcher, McpServer, McpTransport, Procs, Provider, Resume, Session, Start, Started,
    Steered, Verdict,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// L'option que Claude Code offre pour passer la session en « laisser faire ».
pub const BYPASS: &str = "bypassPermissions";

/// Ce que Claude Code range sur le disque et que l'application sait lire.
pub trait SessionFiles: Send + Sync + 'static {
    /// La session a été écrite au moins une fois.
    fn exists(&self, root: &Path, session_id: &str) -> bool;
    /// La session s'arrête au milieu d'un tour : elle a été coupée.
    fn ended_mid_turn(&self, root: &Path, session_id: &str) -> bool;
}

pub struct ClaudeAcp {
    /// `node <adaptateur>`, avec `CLAUDE_CODE_EXECUTABLE` dans l'environnement.
    pub launcher: Launcher,
    pub procs: Arc<dyn Procs>,
    pub files: Arc<dyn SessionFiles>,
}

/// Ce qu'on dit à l'adaptateur en ouvrant une session.
///
/// **`AskUserQuestion` reste éteint** : l'agent aurait sinon deux façons de
/// poser une question, la sienne et `ask` de l'atelier, qui est celle que le
/// téléphone connaît. **`git push` non plus, depuis le shell** : un push passe
/// par l'outil `push`, qui montre à l'humain ce qui part. Une règle de refus
/// et pas une demande de permission, parce qu'en « laisser faire » le moteur
/// ne demande plus rien — et c'est là qu'un push partirait sans témoin.
pub fn quiet_asker() -> Value {
    json!({ "claudeCode": { "options": { "disallowedTools": [
        "AskUserQuestion",
        "Bash(git push:*)",
        "PowerShell(git push:*)",
    ] } } })
}

/// Un serveur MCP, dans la forme qu'attend l'adaptateur. Un serveur stdio n'a
/// **pas** de clé `type` : l'adaptateur le refuse sinon.
pub fn mcp_json(s: &McpServer) -> Value {
    let pairs = |v: &[(String, String)]| {
        Value::Array(v.iter().map(|(n, x)| json!({ "name": n, "value": x })).collect())
    };
    match &s.transport {
        McpTransport::Http { url, headers } => {
            json!({ "name": s.name, "type": "http", "url": url, "headers": pairs(headers) })
        }
        McpTransport::Stdio { command, args, env } => {
            json!({ "name": s.name, "command": command, "args": args, "env": pairs(env) })
        }
    }
}

/// Un serveur MCP décrit à la façon d'ACP, relu dans notre forme.
pub fn mcp_from_json(v: &Value) -> Option<McpServer> {
    let name = v.get("name")?.as_str()?.to_string();
    let pairs = |k: &str| -> Vec<(String, String)> {
        v.get(k)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|p| {
                Some((p.get("name")?.as_str()?.to_string(), p.get("value")?.as_str()?.to_string()))
            })
            .collect()
    };
    let transport = match v.get("url").and_then(Value::as_str) {
        Some(url) => McpTransport::Http { url: url.to_string(), headers: pairs("headers") },
        None => McpTransport::Stdio {
            command: v.get("command")?.as_str()?.to_string(),
            args: v
                .get("args")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|a| a.as_str().map(str::to_string))
                .collect(),
            env: pairs("env"),
        },
    };
    Some(McpServer { name, transport })
}

/// Dire oui comme « laisser faire » le dirait : d'abord l'option qui passe la
/// session en contournement (quitter le mode plan l'offre, et son simple
/// `allow_once` y voudrait dire « par défaut », ce qui ferait redemander) ;
/// sinon un oui unique — `allow_always` écrirait une règle dans les réglages
/// de l'humain, et le contournement n'en a pas besoin.
fn granting(params: &Value) -> Option<String> {
    let opts = params.get("options").and_then(Value::as_array)?;
    let id_of = |o: &Value| o.get("optionId").and_then(Value::as_str).map(str::to_string);
    let kind_is = |o: &&Value, k: &str| o.get("kind").and_then(Value::as_str) == Some(k);
    opts.iter()
        .find(|o| o.get("optionId").and_then(Value::as_str) == Some(BYPASS))
        .or_else(|| opts.iter().find(|o| kind_is(o, "allow_once")))
        .or_else(|| opts.iter().find(|o| kind_is(o, "allow_always")))
        .and_then(id_of)
}

/// Dire non, en choisissant l'option de refus que l'agent propose. Le
/// protocole ne porte qu'un identifiant d'option : **un refus ne peut pas
/// porter de message** — la règle est écrite dans la situation.
fn refusal(params: &Value) -> Value {
    let option = params
        .get("options")
        .and_then(Value::as_array)
        .and_then(|opts| {
            opts.iter().find(|o| {
                o.get("kind").and_then(Value::as_str).is_some_and(|k| k.starts_with("reject"))
            })
        })
        .and_then(|o| o.get("optionId"))
        .and_then(Value::as_str);
    match option {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

/// La demande ACP, dans notre forme.
fn permission_of(request_id: i64, params: &Value) -> Permission {
    let call = params.get("toolCall");
    Permission {
        request_id,
        title: call
            .and_then(|c| c.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        command: call
            .and_then(|c| c.pointer("/rawInput/command"))
            .and_then(Value::as_str)
            .map(str::to_string),
        options: params
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|o| {
                Some(PermissionOption {
                    option_id: o.get("optionId")?.as_str()?.to_string(),
                    name: o.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    kind: match o.get("kind").and_then(Value::as_str) {
                        Some("allow_always") => PermissionKind::AllowAlways,
                        Some("reject_once") => PermissionKind::RejectOnce,
                        Some("reject_always") => PermissionKind::RejectAlways,
                        _ => PermissionKind::AllowOnce,
                    },
                })
            })
            .collect(),
    }
}

struct Inner {
    peer: Arc<Peer>,
    session_id: Mutex<String>,
    child: Mutex<Option<Child>>,
    procs: Arc<dyn Procs>,
    host: Arc<dyn Host>,
    root: String,
    /// L'historique que rejoue `session/load` : l'écran a déjà le sien.
    replaying: AtomicBool,
    /// Nos numéros de demande → l'identifiant JSON-RPC de l'agent.
    asks: Mutex<HashMap<i64, Value>>,
    next_ask: AtomicI64,
    /// La requête `session/prompt` en cours, pour l'oublier si on abandonne.
    turn: Mutex<Option<i64>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Inner {
    fn handle(&self, msg: Incoming) {
        match msg {
            Incoming::Notification { method, params } => {
                if method != "session/update" || self.replaying.load(Ordering::SeqCst) {
                    return;
                }
                for e in translate::update(&params) {
                    self.host.event(e);
                }
            }
            Incoming::Request { id, method, params } => self.request(id, &method, params),
        }
    }

    fn request(&self, id: Value, method: &str, params: Value) {
        match method {
            "fs/read_text_file" => {
                let raw = params.get("path").and_then(Value::as_str).unwrap_or("");
                let Some(path) = within(&self.root, raw) else {
                    log::warn!("[acp] lecture refusée hors du projet : {raw}");
                    return self.peer.reply_err(id, -32000, OUTSIDE);
                };
                match std::fs::read_to_string(&path) {
                    Ok(content) => self.peer.reply(id, json!({ "content": content })),
                    Err(e) => self.peer.reply_err(id, -32000, &format!("cannot read: {e}")),
                }
            }
            "fs/write_text_file" => {
                let raw = params.get("path").and_then(Value::as_str).unwrap_or("");
                let content = params.get("content").and_then(Value::as_str).unwrap_or("");
                let Some(path) = within(&self.root, raw) else {
                    log::warn!("[acp] écriture refusée hors du projet : {raw}");
                    return self.peer.reply_err(id, -32000, OUTSIDE);
                };
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                match std::fs::write(&path, content) {
                    Ok(()) => self.peer.reply(id, Value::Null),
                    Err(e) => self.peer.reply_err(id, -32000, &format!("cannot write: {e}")),
                }
            }
            "session/request_permission" => {
                let ours = self.next_ask.fetch_add(1, Ordering::SeqCst);
                let request = permission_of(ours, &params);
                lock(&self.asks).insert(ours, id.clone());
                match self.host.permission(&request) {
                    Verdict::Ask => {}
                    Verdict::Refuse => {
                        lock(&self.asks).remove(&ours);
                        self.peer.reply(id, refusal(&params));
                    }
                    // L'hôte ne dit oui que si une option le permet (voir
                    // `Host::permission`) ; sans elle, on annule plutôt que
                    // de laisser l'agent attendre une réponse que personne
                    // ne donnera.
                    Verdict::Grant => {
                        lock(&self.asks).remove(&ours);
                        let answer = match granting(&params) {
                            Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option } }),
                            None => json!({ "outcome": { "outcome": "cancelled" } }),
                        };
                        self.peer.reply(id, answer);
                    }
                }
            }
            "elicitation/create" => {
                let ours = self.next_ask.fetch_add(1, Ordering::SeqCst);
                lock(&self.asks).insert(ours, id.clone());
                if let Some(answer) = self.host.elicitation(ours, &params) {
                    lock(&self.asks).remove(&ours);
                    self.peer.reply(id, answer);
                }
            }
            other => {
                log::warn!("[acp] méthode de l'agent non traitée : {other}");
                self.peer.reply_err(id, -32601, "method not handled by this client");
            }
        }
    }
}

pub struct AcpSession(Arc<Inner>);

impl ClaudeAcp {
    fn spawn(&self, cwd: &str) -> Result<Child, String> {
        let mut cmd = self.launcher.command();
        cmd.current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        self.procs.prepare(&mut cmd);
        let child = cmd.spawn().map_err(|e| format!("l'agent n'a pas pu démarrer : {e}"))?;
        self.procs.adopt(&child);
        Ok(child)
    }
}

impl Provider for ClaudeAcp {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn start(&self, spec: Start, host: Arc<dyn Host>) -> Result<Started, String> {
        let mut child = self.spawn(&spec.cwd)?;
        let stdin = child.stdin.take().ok_or("pas de stdin")?;
        let stdout = child.stdout.take().ok_or("pas de stdout")?;
        let stderr = child.stderr.take().ok_or("pas de stderr")?;
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::warn!("[acp stderr] {line}");
            }
        });

        let peer = Peer::new(stdin, true, spec.cwd.clone());
        let inner = Arc::new(Inner {
            peer: peer.clone(),
            session_id: Mutex::new(String::new()),
            child: Mutex::new(Some(child)),
            procs: self.procs.clone(),
            host: host.clone(),
            root: spec.root.clone(),
            replaying: AtomicBool::new(false),
            asks: Mutex::new(HashMap::new()),
            next_ask: AtomicI64::new(1),
            turn: Mutex::new(None),
        });
        {
            let me = inner.clone();
            let host = host.clone();
            peer.listen(BufReader::new(stdout), move |m| me.handle(m), move || host.closed());
        }
        let session = AcpSession(inner.clone());
        let fail = |e: String| {
            session.kill();
            e
        };

        let init = peer
            .request(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": true, "writeTextFile": true },
                        "terminal": false,
                        // Sans elle, les serveurs MCP ne peuvent rien demander :
                        // l'adaptateur répond `decline` à notre place.
                        "elicitation": { "form": {} }
                    }
                }),
                REQUEST_TIMEOUT,
            )
            .map_err(|e| fail(error_text(&e)))?;

        let mcp = Value::Array(spec.mcp.iter().map(mcp_json).collect());
        let root = Path::new(&spec.root);
        let mut resumed = false;
        let mut opened = Value::Null;
        let reloading = matches!(spec.resume, Some(Resume::Load(_)));

        if let Some(resume) = &spec.resume {
            let (method, id, forking) = match resume {
                Resume::Load(id) => ("session/load", id, false),
                Resume::Fork(id) => ("session/fork", id, true),
            };
            // `session/load` rejoue tout l'historique avant de répondre ; tout le
            // rejeu précède la réponse, donc un drapeau levé le temps de la
            // requête suffit.
            inner.replaying.store(true, Ordering::SeqCst);
            let answer = peer.request(
                method,
                json!({ "sessionId": id, "cwd": spec.cwd, "mcpServers": mcp, "_meta": quiet_asker() }),
                REQUEST_TIMEOUT,
            );
            inner.replaying.store(false, Ordering::SeqCst);
            match answer {
                // Un fork qui ne nomme aucune session ne nous donne rien à tenir :
                // l'identifiant envoyé est celui du parent.
                Ok(v) if forking && v.get("sessionId").is_none() => {
                    log::warn!("[acp] le fork n'a rendu aucune session, on repart à neuf")
                }
                Ok(v) => {
                    resumed = true;
                    opened = if v.get("sessionId").is_some() {
                        v
                    } else {
                        json!({ "sessionId": id, "loaded": v })
                    };
                }
                // **Une session qui existe ne se remplace pas.** L'échec vient
                // d'ailleurs (délai, moteur qui tombe) : partir à neuf effacerait
                // la mémoire du fil pour une panne passagère.
                Err(e) if !forking && self.files.exists(root, id) => {
                    log::warn!("[acp] reprise de `{id}` impossible ({}) : on garde la session", error_text(&e));
                    return Err(fail(format!(
                        "La conversation n'a pas pu reprendre sa session ({}). Elle est intacte : réessaie.",
                        error_text(&e)
                    )));
                }
                Err(e) => log::warn!("[acp] reprise impossible ({}), nouvelle session", error_text(&e)),
            }
        }

        if !resumed {
            opened = peer
                .request(
                    "session/new",
                    json!({ "cwd": spec.cwd, "mcpServers": mcp, "_meta": quiet_asker() }),
                    REQUEST_TIMEOUT,
                )
                .map_err(|e| fail(error_text(&e)))?;
        }
        let session_id = opened
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| fail("l'agent n'a rendu aucun identifiant de session".into()))?
            .to_string();
        *lock(&inner.session_id) = session_id.clone();

        let interrupted = resumed && reloading && self.files.ended_mid_turn(root, &session_id);

        // `session/load` rend la mémoire du fil, pas ses réglages : on repose
        // ce qui avait été choisi. Un réglage refusé n'empêche pas d'ouvrir.
        let mut config = translate::config_of(opened.get("configOptions"));
        for (id, value) in &spec.config {
            match session.set_config(id, value) {
                Ok(fresh) => config = fresh,
                Err(e) => log::warn!("[acp] réglage `{id}` = `{value}` refusé à la reprise : {e}"),
            }
        }

        let steer = init
            .pointer("/_meta/steering/supported")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        Ok(Started {
            session: Arc::new(session),
            resumed,
            interrupted,
            config,
            commands: vec![],
            steer,
        })
    }
}

impl Session for AcpSession {
    fn session_id(&self) -> String {
        lock(&self.0.session_id).clone()
    }

    fn prompt(&self, context: Option<&str>, text: &str) -> Result<Receiver<TurnOutcome>, String> {
        // **Deux morceaux, pas un texte** : Claude Code les enregistre ainsi, et
        // relus plus tard chacun garde sa place. Et rien devant une commande :
        // `/compact` n'est une commande que s'il ouvre le message.
        let prompt = match context {
            Some(head) => json!([
                { "type": "text", "text": format!("{head}\n---") },
                { "type": "text", "text": text }
            ]),
            None => json!([{ "type": "text", "text": text }]),
        };
        let inner = &self.0;
        inner.peer.touch();
        let (id, rx) = inner.peer.start(
            "session/prompt",
            json!({ "sessionId": self.session_id(), "prompt": prompt }),
        )?;
        *lock(&inner.turn) = Some(id);
        let (tx, out) = channel();
        let me = inner.clone();
        std::thread::spawn(move || {
            let outcome = match rx.recv() {
                Ok(Ok(v)) => Ok(translate::turn_done(&v)),
                Ok(Err(e)) => Err(e),
                Err(_) => Err(json!("l'agent s'est arrêté")),
            };
            let mut turn = lock(&me.turn);
            if *turn == Some(id) {
                *turn = None;
            }
            drop(turn);
            let _ = tx.send(outcome);
        });
        Ok(out)
    }

    /// `_session/steering`, à la priorité `next` (un correctif à nous, dans
    /// `patches/`) : le message entre entre deux appels d'outil sans rien
    /// avorter. `idleBehavior: promptRequired` fait refuser l'adaptateur quand
    /// le tour vient de finir, au lieu de lancer un tour fantôme.
    fn steer(&self, text: &str) -> Result<Steered, String> {
        let v = self
            .0
            .peer
            .request(
                "_session/steering",
                json!({
                    "sessionId": self.session_id(),
                    "prompt": [{ "type": "text", "text": text }],
                    "_meta": { "steering": { "idleBehavior": "promptRequired" } }
                }),
                REQUEST_TIMEOUT,
            )
            .map_err(|e| error_text(&e))?;
        Ok(match v.get("outcome").and_then(Value::as_str) {
            Some("injected") => Steered::Injected,
            _ => Steered::PromptRequired,
        })
    }

    fn cancel(&self) -> Result<(), String> {
        self.0.peer.notify("session/cancel", json!({ "sessionId": self.session_id() }))
    }

    fn set_config(&self, id: &str, value: &str) -> Result<Vec<crate::event::ConfigOption>, String> {
        let v = self
            .0
            .peer
            .request(
                "session/set_config_option",
                json!({ "sessionId": self.session_id(), "configId": id, "value": value }),
                REQUEST_TIMEOUT,
            )
            .map_err(|e| error_text(&e))?;
        Ok(translate::config_of(v.get("configOptions")))
    }

    fn answer_permission(&self, request_id: i64, option_id: Option<&str>) -> Result<(), String> {
        let id = lock(&self.0.asks)
            .remove(&request_id)
            .ok_or("cette demande n'attend plus de réponse")?;
        let outcome = match option_id {
            Some(o) => json!({ "outcome": "selected", "optionId": o }),
            None => json!({ "outcome": "cancelled" }),
        };
        self.0.peer.reply(id, json!({ "outcome": outcome }));
        Ok(())
    }

    fn answer_elicitation(&self, request_id: i64, result: Value) -> Result<(), String> {
        let id = lock(&self.0.asks)
            .remove(&request_id)
            .ok_or("cette demande n'attend plus de réponse")?;
        self.0.peer.reply(id, result);
        Ok(())
    }

    fn alive(&self) -> bool {
        lock(&self.0.child)
            .as_mut()
            .is_some_and(|c| matches!(c.try_wait(), Ok(None)))
    }

    fn busy(&self) -> bool {
        self.0.peer.busy()
    }

    fn kill(&self) {
        if let Some(child) = lock(&self.0.child).take() {
            let procs = self.0.procs.clone();
            std::thread::spawn(move || procs.kill(child));
        }
    }

    fn kill_now(&self) {
        if let Some(child) = lock(&self.0.child).take() {
            self.0.procs.kill(child);
        }
    }

    fn forget_turn(&self) {
        if let Some(id) = lock(&self.0.turn).take() {
            self.0.peer.forget(id);
        }
    }

    fn last_heard(&self) -> i64 {
        self.0.peer.last_heard()
    }

    fn touch(&self) {
        self.0.peer.touch();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_oui_prefere_le_contournement() {
        let p = json!({ "options": [
            { "optionId": "default", "kind": "allow_once" },
            { "optionId": BYPASS, "kind": "allow_always" }
        ]});
        assert_eq!(granting(&p).as_deref(), Some(BYPASS));
        let p = json!({ "options": [
            { "optionId": "a", "kind": "allow_always" },
            { "optionId": "o", "kind": "allow_once" }
        ]});
        assert_eq!(granting(&p).as_deref(), Some("o"));
    }

    #[test]
    fn le_refus_prend_l_option_de_refus() {
        let p = json!({ "options": [
            { "optionId": "ok", "kind": "allow_once" },
            { "optionId": "no", "kind": "reject_once" }
        ]});
        assert_eq!(refusal(&p), json!({ "outcome": { "outcome": "selected", "optionId": "no" } }));
        assert_eq!(refusal(&json!({})), json!({ "outcome": { "outcome": "cancelled" } }));
    }

    #[test]
    fn un_serveur_stdio_n_a_pas_de_type() {
        let s = McpServer {
            name: "x".into(),
            transport: McpTransport::Stdio { command: "c".into(), args: vec![], env: vec![] },
        };
        assert!(mcp_json(&s).get("type").is_none());
        assert_eq!(mcp_from_json(&mcp_json(&s)), Some(s));
    }
}
