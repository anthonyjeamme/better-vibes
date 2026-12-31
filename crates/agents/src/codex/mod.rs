//! Codex, par `codex app-server` : JSON-RPC en lignes sur ses tuyaux, sans le
//! champ `jsonrpc`.
//!
//! Le vocabulaire de Codex : un **thread** est une conversation (c'est son
//! identifiant qu'on retient pour la rouvrir), un **turn** est un tour. Les
//! réglages (modèle, effort, autorisations) partent avec chaque tour : rien à
//! reposer à la reprise, on les garde ici et on les renvoie.

pub mod translate;

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::event::{
    ConfigChoice, ConfigOption, Permission, PermissionKind, PermissionOption, TurnDone,
    TurnOutcome, TurnUsage,
};
use crate::rpc::{error_text, Incoming, Peer};
use crate::session::{
    Host, Launcher, McpServer, McpTransport, Procs, Provider, Resume, Session, Start, Started,
    Steered, Verdict,
};
use translate::{models_of, usage_between, usage_total, Model, Translator};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Le délai que Codex laisse à un outil MCP. Le nôtre attend jusqu'à dix
/// minutes (`run_start` avec `wait`) : il faut laisser passer plus que ça,
/// sans quoi c'est Codex qui tranche et l'agent perd le verdict.
const MCP_TOOL_TIMEOUT_SEC: u64 = 900;

pub struct Codex {
    /// `codex` ou `node codex.js` ; on ajoute `app-server`.
    pub launcher: Launcher,
    pub procs: Arc<dyn Procs>,
}

/// Comment répondre à une demande qu'on a fait remonter.
#[derive(Clone, Copy)]
enum AskKind {
    /// `item/…/requestApproval` : `{decision: accept|acceptForSession|decline|cancel}`.
    Decision,
    /// L'ancienne forme (`execCommandApproval`, `applyPatchApproval`).
    Legacy,
    /// `mcpServer/elicitation/request` : la réponse MCP telle quelle.
    Elicitation,
}

struct Turn {
    id: Option<String>,
    sink: crate::session::TurnSink,
    translator: Translator,
    usage: TurnUsage,
    /// Une erreur définitive annoncée pendant le tour (`error`).
    error: Option<Value>,
    /// Ce « tour » est un `/compact` : il finit avec le compactage.
    compacting: bool,
}

/// La seule commande que Codex comprend chez nous : réécrire sa mémoire.
pub const COMPACT: &str = "compact";

struct State {
    thread_id: String,
    model: Option<String>,
    effort: Option<String>,
    models: Vec<Model>,
    turns: Vec<Turn>,
    total: TurnUsage,
    // Une notification peut précéder la réponse de turn/start et son identifiant.
    deferred: Option<Vec<(String, Value)>>,
}

struct Inner {
    peer: Arc<Peer>,
    child: Mutex<Option<Child>>,
    procs: Arc<dyn Procs>,
    host: Arc<dyn Host>,
    cwd: String,
    state: Mutex<State>,
    asks: Mutex<HashMap<i64, (Value, AskKind)>>,
    next_ask: AtomicI64,
    /// Qui attend la fin d'une connexion au compte (`account/login/completed`).
    login: Mutex<Option<Sender<Value>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

const DECISIONS: [(&str, &str, PermissionKind); 3] = [
    ("accept", "Allow", PermissionKind::AllowOnce),
    ("acceptForSession", "Allow for this session", PermissionKind::AllowAlways),
    ("decline", "Deny", PermissionKind::RejectOnce),
];

/// Les choix qu'offre Codex pour cette demande, parmi ceux qu'on sait dire.
fn options_of(params: &Value) -> Vec<PermissionOption> {
    let offered: Option<Vec<&str>> = params
        .get("availableDecisions")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect());
    DECISIONS
        .iter()
        .filter(|(id, _, _)| offered.as_ref().is_none_or(|o| o.contains(id) || *id == "decline"))
        .map(|(id, name, kind)| PermissionOption {
            option_id: id.to_string(),
            name: name.to_string(),
            kind: *kind,
        })
        .collect()
}

fn legacy(decision: &str) -> &'static str {
    match decision {
        "accept" => "approved",
        "acceptForSession" => "approved_for_session",
        "decline" => "denied",
        _ => "abort",
    }
}

/// Un nom de serveur MCP utilisable comme clé de configuration Codex
/// (`mcp_servers.<nom>`).
fn key_of(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

/// Les serveurs MCP, en surcharges de configuration : Codex les lit au
/// démarrage du thread, sans toucher à `~/.codex/config.toml`.
pub fn mcp_config(servers: &[McpServer]) -> Map<String, Value> {
    let mut out = Map::new();
    for s in servers {
        let entry = match &s.transport {
            McpTransport::Http { url, headers } => {
                let headers: Map<String, Value> =
                    headers.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
                let mut e = json!({ "url": url, "tool_timeout_sec": MCP_TOOL_TIMEOUT_SEC });
                if !headers.is_empty() {
                    e["http_headers"] = Value::Object(headers);
                }
                e
            }
            McpTransport::Stdio { command, args, env } => {
                let env: Map<String, Value> = env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
                json!({ "command": command, "args": args, "env": env, "tool_timeout_sec": MCP_TOOL_TIMEOUT_SEC })
            }
        };
        out.insert(format!("mcp_servers.{}", key_of(&s.name)), entry);
    }
    out
}

impl State {
    fn current(&self) -> Option<&Model> {
        let id = self.model.as_deref()?;
        self.models.iter().find(|m| m.id == id)
    }

    /// Le modèle et son effort, tels que l'interface les montre.
    fn options(&self) -> Vec<ConfigOption> {
        let mut out = vec![ConfigOption {
            id: "model".into(),
            name: "Model".into(),
            current_value: self.model.clone(),
            options: self
                .models
                .iter()
                .map(|m| ConfigChoice {
                    value: m.id.clone(),
                    name: m.name.clone(),
                    description: m.description.clone(),
                })
                .collect(),
        }];
        if let Some(m) = self.current().filter(|m| !m.efforts.is_empty()) {
            out.push(ConfigOption {
                id: "effort".into(),
                name: "Effort".into(),
                current_value: self.effort.clone(),
                options: m.efforts.clone(),
            });
        }
        out
    }

    /// Change de modèle ; l'effort suit s'il n'existe pas chez le nouveau.
    fn pick_model(&mut self, id: &str) -> Result<(), String> {
        let m = self
            .models
            .iter()
            .find(|m| m.id == id)
            .ok_or_else(|| format!("modèle inconnu de Codex : {id}"))?
            .clone();
        self.model = Some(m.id.clone());
        let keeps = self.effort.as_ref().is_some_and(|e| m.efforts.iter().any(|c| &c.value == e));
        if !keeps {
            self.effort = m.default_effort.clone();
        }
        Ok(())
    }

    fn pick_effort(&mut self, value: &str) -> Result<(), String> {
        let ok = self.current().is_none_or(|m| m.efforts.iter().any(|c| c.value == value));
        if !ok {
            return Err(format!("effort inconnu pour ce modèle : {value}"));
        }
        self.effort = Some(value.to_string());
        Ok(())
    }
}

impl Turn {
    fn new(host: &Arc<dyn Host>, tx: Option<Sender<TurnOutcome>>, id: Option<String>, compacting: bool) -> Self {
        Self {
            id, compacting, error: None, usage: TurnUsage::default(),
            sink: crate::session::TurnSink::new(host, tx),
            translator: Translator::default(),
        }
    }
}

impl State {
    fn receive(&mut self, host: &Arc<dyn Host>, method: &str, p: &Value) {
        if p.get("threadId").and_then(Value::as_str).is_some_and(|id| id != self.thread_id) {
            return;
        }
        let id = p.pointer("/turn/id").or_else(|| p.get("turnId")).and_then(Value::as_str);
        let mut index = match id {
            Some(id) => self.turns.iter().position(|t| t.id.as_deref() == Some(id)),
            None if method == "turn/completed" && self.turns.len() != 1 => None,
            None => self.turns.len().checked_sub(1),
        };
        if index.is_none() && (method == "turn/started" || method == "item/agentMessage/delta") {
            let Some(id) = id else { return };
            if let Some(i) = self.turns.iter().position(|t| t.id.is_none()) {
                self.turns[i].id = Some(id.into());
                index = Some(i);
            } else {
                self.turns.push(Turn::new(host, None, Some(id.into()), false));
                index = Some(self.turns.len() - 1);
            }
        }
        if method == "thread/tokenUsage/updated" {
            if let Some(total) = usage_total(p) {
                let delta = usage_between(self.total, total);
                self.total = total;
                if let Some(i) = index {
                    let u = &mut self.turns[i].usage;
                    u.input += delta.input;
                    u.output += delta.output;
                    u.cache_read += delta.cache_read;
                    u.cache_write += delta.cache_write;
                }
            }
        }
        let Some(i) = index else {
            if id.is_none() || method == "thread/tokenUsage/updated" {
                for event in Translator::default().notification(method, p) {
                    host.event(event);
                }
            }
            return;
        };
        let turn = &mut self.turns[i];
        if method == "error" && !p.get("willRetry").and_then(Value::as_bool).unwrap_or(false) {
            turn.error = Some(p.get("error").unwrap_or(p).clone());
        }
        for event in turn.translator.notification(method, p) {
            turn.sink.record(&event);
            match (turn.id.as_deref(), event) {
                (Some(id), crate::Event::Text { text }) => host.turn_text(id, text, turn.sink.spontaneous()),
                (_, event) => host.event(event),
            }
        }
        let compacted = turn.compacting && method == "item/completed"
            && p.pointer("/item/type").and_then(Value::as_str) == Some("contextCompaction");
        if method == "turn/completed" || compacted {
            let turn = self.turns.remove(i);
            let status = if compacted { "completed" } else {
                p.pointer("/turn/status").and_then(Value::as_str).unwrap_or("")
            };
            let usage = Some(turn.usage);
            turn.sink.finish(match status {
                "completed" => Ok(TurnDone { stop_reason: "end_turn".into(), usage }),
                "interrupted" => Ok(TurnDone { stop_reason: "cancelled".into(), usage }),
                _ => Err(p.pointer("/turn/error").filter(|e| !e.is_null()).cloned()
                    .or(turn.error).unwrap_or_else(|| json!(format!("le tour a échoué ({status})")))),
            });
        }
    }
}

impl Inner {
    fn handle(&self, msg: Incoming) {
        // Pour comprendre ce que Codex envoie vraiment : `BV_CODEX_TRACE=1`.
        if std::env::var_os("BV_CODEX_TRACE").is_some() {
            let line: String = format!("{msg:?}").chars().take(1500).collect();
            log::info!("[codex] ← {line}");
            eprintln!("[codex] ← {line}");
        }
        match msg {
            Incoming::Notification { method, params } => self.notification(&method, &params),
            Incoming::Request { id, method, params } => self.request(id, &method, params),
        }
    }

    fn notification(&self, method: &str, p: &Value) {
        if method == "account/login/completed" {
            if let Some(tx) = lock(&self.login).take() {
                let _ = tx.send(p.clone());
            }
            return;
        }
        let mut st = lock(&self.state);
        if let Some(queue) = &mut st.deferred {
            queue.push((method.to_owned(), p.clone()));
            return;
        }
        st.receive(&self.host, method, p);
    }

    fn ask(&self, id: Value, kind: AskKind) -> i64 {
        let ours = self.next_ask.fetch_add(1, Ordering::SeqCst);
        lock(&self.asks).insert(ours, (id, kind));
        ours
    }

    fn answer(&self, ours: i64, decision: &str) {
        if let Some((id, kind)) = lock(&self.asks).remove(&ours) {
            let d = match kind {
                AskKind::Legacy => legacy(decision),
                _ => decision,
            };
            self.peer.reply(id, json!({ "decision": d }));
        }
    }

    fn request(&self, id: Value, method: &str, params: Value) {
        let kind = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                AskKind::Decision
            }
            "execCommandApproval" | "applyPatchApproval" => AskKind::Legacy,
            "mcpServer/elicitation/request" => {
                let ours = self.ask(id.clone(), AskKind::Elicitation);
                if let Some(answer) = self.host.elicitation(ours, &params) {
                    lock(&self.asks).remove(&ours);
                    self.peer.reply(id, answer);
                }
                return;
            }
            other => {
                log::warn!("[codex] demande non traitée : {other}");
                return self.peer.reply_err(id, -32601, "method not handled by this client");
            }
        };

        let command = translate::inner_command(&params);
        let title = params
            .get("reason")
            .and_then(Value::as_str)
            .filter(|r| !r.trim().is_empty())
            .map(str::to_string)
            .or_else(|| command.clone())
            .unwrap_or_else(|| {
                if method.contains("fileChange") || method == "applyPatchApproval" {
                    "Edit files".into()
                } else {
                    "Run a command".into()
                }
            });
        let ours = self.ask(id, kind);
        let request = Permission {
            request_id: ours,
            title,
            command,
            tool: None,
            path: None,
            options: options_of(&params),
        };
        match self.host.permission(&request) {
            Verdict::Ask => {}
            Verdict::Grant => self.answer(ours, "accept"),
            Verdict::Refuse => self.answer(ours, "decline"),
        }
    }

    /// Les autorisations du tour : **Codex demande toujours** pour toute
    /// commande qui n'est pas une simple lecture (`untrusted`), y compris en
    /// « laisser faire ».
    ///
    /// C'est l'atelier qui répond oui à sa place quand le projet a dit de
    /// laisser faire (`Host::permission`, `Verdict::Grant`) — **après** avoir
    /// passé la demande aux règles du projet : pas de `git push` au shell, pas
    /// de service déclaré lancé à la main. Avec `never`, Codex exécutait sans
    /// rien demander et ces règles n'étaient jamais consultées.
    ///
    /// **Jamais le bac à sable de Codex, et c'est mesuré.** Sous Windows, en
    /// `workspaceWrite`, Codex passe ses commandes par son « code mode », et un
    /// simple `git --version` y reste bloqué (« Script running ») jusqu'à ce que
    /// le modèle abandonne — huit appels pour rien. Sans bac à sable, la même
    /// commande passe par `commandExecution` et répond tout de suite. C'est
    /// aussi le contrat de l'atelier avec Claude : pas de bac à sable, une
    /// question à l'humain — ou à ses règles.
    fn policy(&self) -> (Value, Value) {
        policy()
    }
}

/// Voir `Inner::policy` : la même réponse quel que soit « laisser faire ».
fn policy() -> (Value, Value) {
    (json!("untrusted"), json!({ "type": "dangerFullAccess" }))
}

pub struct CodexSession(Arc<Inner>);

/// Un hôte muet, pour les questions qu'on pose à `app-server` sans ouvrir de
/// conversation (modèles, compte, limites).
struct Mute;
impl Host for Mute {
    fn event(&self, _: crate::event::Event) {}
    fn permission(&self, _: &Permission) -> Verdict {
        Verdict::Refuse
    }
    fn elicitation(&self, _: i64, _: &Value) -> Option<Value> {
        Some(json!({ "action": "cancel" }))
    }
    fn closed(&self) {}
    fn trusted(&self) -> bool {
        false
    }
}

/// Le compte connecté à Codex.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    /// `chatgpt` (un abonnement) ou `apiKey` (payé à l'usage).
    pub kind: String,
    /// `plus`, `pro`… quand c'est un abonnement.
    pub plan: Option<String>,
}

/// La réponse de `account/read`.
pub fn account_of(v: &Value) -> Option<Account> {
    let a = v.get("account").filter(|a| a.is_object())?;
    Some(Account {
        kind: a.get("type").and_then(Value::as_str).unwrap_or("unknown").to_string(),
        plan: a.get("planType").and_then(Value::as_str).map(str::to_string),
    })
}

impl Codex {
    fn spawn(&self, cwd: &str) -> Result<Child, String> {
        let mut cmd = self.launcher.command();
        cmd.arg("app-server")
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        self.procs.prepare(&mut cmd);
        let child = cmd.spawn().map_err(|e| format!("Codex n'a pas pu démarrer : {e}"))?;
        self.procs.adopt(&child);
        Ok(child)
    }

    /// Lance un `app-server`, le salue, et rend de quoi lui parler.
    fn open(&self, cwd: &str, host: Arc<dyn Host>) -> Result<Arc<Inner>, String> {
        let mut child = self.spawn(cwd)?;
        let stdin = child.stdin.take().ok_or("pas de stdin")?;
        let stdout = child.stdout.take().ok_or("pas de stdout")?;
        let stderr = child.stderr.take().ok_or("pas de stderr")?;
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::warn!("[codex stderr] {line}");
            }
        });
        let peer = Peer::new(stdin, false, format!("codex {cwd}"));
        let inner = Arc::new(Inner {
            peer: peer.clone(),
            child: Mutex::new(Some(child)),
            procs: self.procs.clone(),
            host: host.clone(),
            cwd: cwd.to_string(),
            state: Mutex::new(State {
                thread_id: String::new(),
                model: None,
                effort: None,
                models: vec![],
                turns: vec![],
                total: TurnUsage::default(),
                deferred: None,
            }),
            asks: Mutex::new(HashMap::new()),
            next_ask: AtomicI64::new(1),
            login: Mutex::new(None),
        });
        {
            let me = inner.clone();
            let gone = inner.clone();
            peer.listen(BufReader::new(stdout), move |m| me.handle(m), move || {
                // Codex est mort : un tour en cours ne finira jamais. On le
                // dit tout de suite plutôt qu'après une demi-heure de silence.
                let turns = std::mem::take(&mut lock(&gone.state).turns);
                for turn in turns {
                    turn.sink.finish(Err(json!("Codex s'est arrêté en plein tour")));
                }
                host.closed()
            });
        }
        let session = CodexSession(inner.clone());
        let init = peer.request(
            "initialize",
            json!({
                "clientInfo": { "name": "better-vibes", "title": "better-vibes", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true, "optOutNotificationMethods": ["turn/diff/updated"] }
            }),
            Duration::from_secs(30),
        );
        if let Err(e) = init {
            session.kill();
            return Err(format!("Codex ne répond pas : {}", error_text(&e)));
        }
        let _ = peer.notify("initialized", Value::Null);
        Ok(inner)
    }

    /// Les modèles proposés au compte connecté, sans ouvrir de conversation.
    pub fn models(&self, cwd: &str) -> Result<Vec<Model>, String> {
        let inner = self.open(cwd, Arc::new(Mute))?;
        let session = CodexSession(inner.clone());
        let out = list_models(&inner.peer);
        session.kill();
        out
    }

    /// Le compte connecté à Codex, demandé à `app-server` (`account/read`) :
    /// `None` quand personne n'est connecté.
    pub fn account(&self, cwd: &str) -> Result<Option<Account>, String> {
        let inner = self.open(cwd, Arc::new(Mute))?;
        let session = CodexSession(inner.clone());
        let out = inner
            .peer
            .request("account/read", json!({}), REQUEST_TIMEOUT)
            .map(|v| account_of(&v))
            .map_err(|e| error_text(&e));
        session.kill();
        out
    }

    /// Se connecter avec un compte ChatGPT : Codex donne l'adresse de sa page
    /// de connexion, `open` l'ouvre dans le navigateur, et on attend que la
    /// personne ait fini (au plus `wait`).
    pub fn login(&self, cwd: &str, open: impl FnOnce(&str), wait: Duration) -> Result<Option<Account>, String> {
        let inner = self.open(cwd, Arc::new(Mute))?;
        let session = CodexSession(inner.clone());
        let run = || -> Result<Option<Account>, String> {
            let (tx, rx) = channel();
            *lock(&inner.login) = Some(tx);
            let started = inner
                .peer
                .request("account/login/start", json!({ "type": "chatgpt" }), REQUEST_TIMEOUT)
                .map_err(|e| error_text(&e))?;
            let url = started
                .get("authUrl")
                .and_then(Value::as_str)
                .ok_or("Codex n'a pas donné de page de connexion")?;
            open(url);
            let done = rx.recv_timeout(wait).map_err(|_| "connexion non terminée à temps".to_string())?;
            if done.get("success").and_then(Value::as_bool) != Some(true) {
                return Err(done.get("error").and_then(Value::as_str).unwrap_or("connexion refusée").to_string());
            }
            inner
                .peer
                .request("account/read", json!({}), REQUEST_TIMEOUT)
                .map(|v| account_of(&v))
                .map_err(|e| error_text(&e))
        };
        let out = run();
        session.kill();
        out
    }

    /// Les limites du forfait, demandées à Codex sans ouvrir de conversation
    /// (`account/rateLimits/read`) : rien n'est consommé.
    pub fn limits(&self, cwd: &str) -> Result<Vec<crate::event::Limit>, String> {
        let inner = self.open(cwd, Arc::new(Mute))?;
        let session = CodexSession(inner.clone());
        let out = inner
            .peer
            .request("account/rateLimits/read", json!({}), REQUEST_TIMEOUT)
            .map(|v| translate::limits_of(v.get("rateLimits").unwrap_or(&Value::Null)))
            .map_err(|e| error_text(&e));
        session.kill();
        out
    }
}

fn list_models(peer: &Peer) -> Result<Vec<Model>, String> {
    let mut all = Vec::new();
    let mut cursor: Option<String> = None;
    // Lu par pages ; borné, au cas où le curseur ne finirait jamais.
    for _ in 0..10 {
        let params = match &cursor {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let page = peer
            .request("model/list", params, REQUEST_TIMEOUT)
            .map_err(|e| error_text(&e))?;
        all.extend(models_of(&page));
        cursor = page.get("nextCursor").and_then(Value::as_str).map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    Ok(all)
}

impl Provider for Codex {
    fn id(&self) -> &'static str {
        "codex"
    }

    fn start(&self, spec: Start, host: Arc<dyn Host>) -> Result<Started, String> {
        let inner = self.open(&spec.cwd, host)?;
        let session = CodexSession(inner.clone());
        let fail = |e: String| {
            session.kill();
            e
        };
        let peer = inner.peer.clone();

        let models = list_models(&peer).map_err(fail)?;
        {
            let mut st = lock(&inner.state);
            st.models = models;
            let fallback = st.models.iter().find(|m| m.is_default).or(st.models.first()).map(|m| m.id.clone());
            let wanted = spec.config.iter().find(|(k, _)| k == "model").map(|(_, v)| v.clone());
            let model = wanted
                .filter(|w| st.models.iter().any(|m| &m.id == w))
                .or(fallback);
            if let Some(m) = model {
                st.pick_model(&m).map_err(fail)?;
            }
            if let Some((_, e)) = spec.config.iter().find(|(k, _)| k == "effort") {
                // Un effort que ce modèle ne connaît pas garde celui par défaut.
                let _ = st.pick_effort(e);
            }
        }

        let mut config = mcp_config(&spec.mcp);
        config.insert("tools.update_plan.enabled".into(), json!(true));
        let model = lock(&inner.state).model.clone();
        let base = json!({ "cwd": spec.cwd, "model": model, "config": config, "ephemeral": spec.ephemeral });

        let mut resumed = false;
        let mut lost = None;
        let mut thread = None;
        if let Some(resume) = &spec.resume {
            let (method, id) = match resume {
                Resume::Load(id) => ("thread/resume", id),
                Resume::Fork(id) => ("thread/fork", id),
            };
            let mut params = base.clone();
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
            match peer.request(method, params, REQUEST_TIMEOUT) {
                Ok(v) => {
                    resumed = true;
                    thread = Some(v);
                }
                // Un fil qu'on ne retrouve pas repart à neuf ; tout autre échec
                // garde la session pour la prochaine fois.
                Err(e) => {
                    let text = error_text(&e);
                    let missing = text.to_lowercase().contains("not found")
                        || text.to_lowercase().contains("no rollout");
                    if matches!(resume, Resume::Load(_)) && !missing {
                        return Err(fail(format!(
                            "La conversation n'a pas pu reprendre sa session Codex ({text}). Elle est intacte : réessaie."
                        )));
                    }
                    log::warn!("[codex] reprise impossible ({text}), nouveau fil");
                    lost = Some(if matches!(resume, Resume::Fork(_)) { "fork" } else { "load" });
                }
            }
        }
        let thread = match thread {
            Some(t) => t,
            None => peer
                .request("thread/start", base, REQUEST_TIMEOUT)
                .map_err(|e| fail(format!("Codex n'a pas ouvert de fil : {}", error_text(&e))))?,
        };
        let thread_id = thread
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .ok_or_else(|| fail("Codex n'a rendu aucun identifiant de fil".into()))?
            .to_string();
        let options = {
            let mut st = lock(&inner.state);
            st.thread_id = thread_id;
            st.options()
        };

        Ok(Started {
            session: Arc::new(session),
            resumed,
            interrupted: false,
            config: options,
            commands: vec![crate::event::SlashCommand {
                name: COMPACT.into(),
                description: Some("Compact the conversation".into()),
            }],
            steer: true,
            lost,
        })
    }
}

impl CodexSession {
    /// `/compact` : Codex a sa requête pour ça (`thread/compact/start`). Le
    /// « tour » qu'on rend finit avec le compactage — par `turn/completed` si
    /// Codex en ouvre un, sinon par la fin de l'item `contextCompaction`.
    fn compact(&self) -> Result<Receiver<TurnOutcome>, String> {
        let inner = &self.0;
        let (tx, rx) = channel();
        let thread = {
            let mut st = lock(&inner.state);
            if !st.turns.is_empty() {
                return Err("un tour est déjà en cours".into());
            }
            st.turns.push(Turn::new(&inner.host, Some(tx), None, true));
            st.thread_id.clone()
        };
        inner.peer.touch();
        match inner.peer.request("thread/compact/start", json!({ "threadId": thread }), REQUEST_TIMEOUT) {
            Ok(_) => Ok(rx),
            Err(e) => {
                let mut st = lock(&inner.state);
                if let Some(i) = st.turns.iter().position(|t| t.compacting) {
                    st.turns.remove(i).sink.finish(Err(e));
                }
                Ok(rx)
            }
        }
    }
}

impl Session for CodexSession {
    fn session_id(&self) -> String {
        lock(&self.0.state).thread_id.clone()
    }

    fn prompt(&self, context: Option<&str>, text: &str) -> Result<Receiver<TurnOutcome>, String> {
        // Une commande part nue (sans situation devant) : c'est le seul cas où
        // `/compact` est une commande et pas une phrase.
        if context.is_none() && text.trim().strip_prefix('/').map(str::trim) == Some(COMPACT) {
            return self.compact();
        }
        let inner = &self.0;
        let mut input = Vec::new();
        if let Some(head) = context {
            input.push(json!({ "type": "text", "text": format!("{head}\n---") }));
        }
        input.push(json!({ "type": "text", "text": text }));
        let (approval, sandbox) = inner.policy();
        let (tx, rx) = channel();
        let params = {
            let mut st = lock(&inner.state);
            if !st.turns.is_empty() {
                return Err("un tour est déjà en cours".into());
            }
            st.turns.push(Turn::new(&inner.host, Some(tx), None, false));
            st.deferred = Some(vec![]);
            json!({
                "threadId": st.thread_id,
                "input": input,
                "cwd": inner.cwd,
                "model": st.model,
                "effort": st.effort,
                "summary": "auto",
                "approvalPolicy": approval,
                "sandboxPolicy": sandbox,
            })
        };
        inner.peer.touch();
        let result = inner.peer.request("turn/start", params, REQUEST_TIMEOUT);
        let mut st = lock(&inner.state);
        if let Some(i) = st.turns.iter().position(|t| !t.sink.spontaneous()) {
            match result {
                Ok(v) => st.turns[i].id = v.pointer("/turn/id").and_then(Value::as_str).map(str::to_string),
                Err(e) => st.turns.remove(i).sink.finish(Err(e)),
            }
        }
        for (method, p) in st.deferred.take().unwrap_or_default() {
            st.receive(&inner.host, &method, &p);
        }
        Ok(rx)
    }

    fn steer(&self, text: &str) -> Result<Steered, String> {
        let (thread, turn) = {
            let st = lock(&self.0.state);
            (st.thread_id.clone(), st.turns.last().and_then(|t| t.id.clone()))
        };
        let Some(turn) = turn else { return Ok(Steered::PromptRequired) };
        match self.0.peer.request(
            "turn/steer",
            json!({ "threadId": thread, "expectedTurnId": turn, "input": [{ "type": "text", "text": text }] }),
            REQUEST_TIMEOUT,
        ) {
            Ok(_) => Ok(Steered::Injected),
            // Le tour a fini entre-temps : le message part comme un message.
            Err(e) => {
                log::info!("[codex] message non glissé : {}", error_text(&e));
                Ok(Steered::PromptRequired)
            }
        }
    }

    fn cancel(&self) -> Result<(), String> {
        let (thread, turn) = {
            let st = lock(&self.0.state);
            (st.thread_id.clone(), st.turns.last().and_then(|t| t.id.clone()))
        };
        let Some(turn) = turn else { return Ok(()) };
        let (id, rx) = self
            .0
            .peer
            .start("turn/interrupt", json!({ "threadId": thread, "turnId": turn }))?;
        // La fin du tour arrive par `turn/completed` ; la réponse ici ne sert
        // qu'à ne pas laisser l'entrée traîner.
        let peer = self.0.peer.clone();
        std::thread::spawn(move || {
            if rx.recv_timeout(REQUEST_TIMEOUT).is_err() {
                peer.forget(id);
            }
        });
        Ok(())
    }

    fn set_config(&self, id: &str, value: &str) -> Result<Vec<ConfigOption>, String> {
        let mut st = lock(&self.0.state);
        match id {
            "model" => st.pick_model(value)?,
            "effort" => st.pick_effort(value)?,
            // Le mode d'autorisation se lit chez l'hôte à chaque tour.
            _ => {}
        }
        Ok(st.options())
    }

    fn answer_permission(&self, request_id: i64, option_id: Option<&str>) -> Result<(), String> {
        if !lock(&self.0.asks).contains_key(&request_id) {
            return Err("cette demande n'attend plus de réponse".into());
        }
        self.0.answer(request_id, option_id.unwrap_or("cancel"));
        Ok(())
    }

    fn answer_elicitation(&self, request_id: i64, result: Value) -> Result<(), String> {
        let (id, _) = lock(&self.0.asks)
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
        self.0.peer.busy() || !lock(&self.0.state).turns.is_empty()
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
        let mut st = lock(&self.0.state);
        if let Some(i) = st.turns.iter().position(|t| !t.sink.spontaneous()) {
            st.turns.remove(i).sink.finish(Err(json!("tour sans réponse")));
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
    fn le_compte_sans_l_adresse() {
        let v = json!({ "account": { "type": "chatgpt", "email": "x@y.z", "planType": "plus" }, "requiresOpenaiAuth": true });
        assert_eq!(account_of(&v), Some(Account { kind: "chatgpt".into(), plan: Some("plus".into()) }));
        assert_eq!(account_of(&json!({ "account": null, "requiresOpenaiAuth": true })), None);
    }

    #[test]
    fn les_choix_suivent_ce_que_codex_offre() {
        let p = json!({ "availableDecisions": ["accept", { "acceptWithExecpolicyAmendment": {} }, "cancel"] });
        let ids: Vec<String> = options_of(&p).into_iter().map(|o| o.option_id).collect();
        assert_eq!(ids, vec!["accept", "decline"]);
        let all: Vec<String> = options_of(&json!({})).into_iter().map(|o| o.option_id).collect();
        assert_eq!(all, vec!["accept", "acceptForSession", "decline"]);
    }

    #[test]
    fn notre_serveur_mcp_devient_une_surcharge() {
        let c = mcp_config(&[McpServer {
            name: "better-vibes".into(),
            transport: McpTransport::Http { url: "http://127.0.0.1:1/mcp/x".into(), headers: vec![] },
        }]);
        assert_eq!(
            c.get("mcp_servers.better-vibes"),
            Some(&json!({ "url": "http://127.0.0.1:1/mcp/x", "tool_timeout_sec": 900 }))
        );
        assert!(key_of("a.b c") == "a_b_c");
    }

    #[test]
    fn relances_entrelacees_et_fin_dupliquee() {
        let log = Arc::new(crate::session::TurnLog::default());
        let host: Arc<dyn Host> = log.clone();
        let (tx, rx) = channel();
        let mut st = State {
            thread_id: "parent".into(), model: None, effort: None, models: vec![],
            turns: vec![Turn::new(&host, Some(tx), Some("humain".into()), false)],
            total: TurnUsage::default(), deferred: None,
        };
        st.receive(&host, "turn/started", &json!({"threadId":"enfant","turn":{"id":"x"}}));
        for id in ["humain", "a", "a", "b"] {
            st.receive(&host, "turn/started", &json!({"threadId":"parent","turn":{"id":id}}));
        }
        for (id, text, n) in [("a","réponse ",2), ("b","autre",5), ("humain","oui",9), ("a","finale",10)] {
            st.receive(&host, "item/agentMessage/delta", &json!({"turnId":id,"delta":text}));
            st.receive(&host, "thread/tokenUsage/updated", &json!({
                "turnId":id,"tokenUsage":{"total":{"outputTokens":n}}
            }));
        }
        for id in ["b", "b", "humain", "a"] {
            st.receive(&host, "turn/completed", &json!({"turn":{"id":id,"status":"completed"}}));
        }
        assert!(st.turns.is_empty());
        assert_eq!(rx.recv().unwrap().unwrap().usage.unwrap().output, 4);
        assert_eq!(*log.starts.lock().unwrap(), [false, true, true]);
        let ends = log.ends.lock().unwrap();
        assert_eq!(ends.len(), 3);
        assert_eq!(ends[0].1, "autre");
        assert_eq!(ends[1].1, "oui");
        assert_eq!(ends[2].1, "réponse finale");
        assert_eq!(ends[2].2.as_ref().unwrap().usage.unwrap().output, 3);
    }

    #[test]
    fn l_effort_suit_le_modele() {
        let m = |id: &str, efforts: &[&str], def: &str| Model {
            id: id.into(),
            name: id.into(),
            description: None,
            efforts: efforts
                .iter()
                .map(|e| ConfigChoice { value: e.to_string(), name: e.to_string(), description: None })
                .collect(),
            default_effort: Some(def.into()),
            is_default: false,
        };
        let mut st = State {
            thread_id: String::new(),
            model: None,
            effort: None,
            models: vec![m("a", &["low", "ultra"], "low"), m("b", &["low", "high"], "high")],
            turns: vec![],
            total: TurnUsage::default(),
            deferred: None,
        };
        st.pick_model("a").unwrap();
        st.pick_effort("ultra").unwrap();
        st.pick_model("b").unwrap();
        assert_eq!(st.effort.as_deref(), Some("high"));
        st.pick_effort("low").unwrap();
        st.pick_model("a").unwrap();
        assert_eq!(st.effort.as_deref(), Some("low"));
        assert!(st.pick_model("zz").is_err());
    }
}
