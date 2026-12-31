//! Claude, par le SDK Claude Agent.
//!
//! Un petit programme Node à nous (`sidecar/claude.mjs`) tient le SDK et lui
//! relaie nos demandes ; on lui parle en lignes JSON sur ses tuyaux, sans
//! champ `jsonrpc`. Une session = un processus = une `query()` du SDK, vivante
//! d'un tour à l'autre : les messages de l'humain entrent dans sa file.
//!
//! Ce que le SDK apporte et qu'ACP ne donnait pas : le message glissé en cours
//! de tour sans patch (`priority: "next"`), la reprise d'un tour coupé, les
//! limites du forfait (`rate_limit_event`), les reprises après une erreur
//! d'API (`api_retry`), un signal de compactage qui n'est pas une phrase.

pub mod translate;
pub mod usage;

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::event::{ConfigOption, Permission, PermissionKind, PermissionOption, TurnOutcome, TurnUsage};
use crate::rpc::{error_text, Incoming, Peer};
use crate::session::{
    Host, Launcher, McpServer, McpTransport, Procs, Provider, Resume, Session, Start, Started,
    Steered, Verdict,
};
use translate::{ending, models_of, options_of, Ending, Model, Translator};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// Ouvrir une session attend que Claude Code ait démarré et chargé ses
/// serveurs MCP : bien plus qu'une requête ordinaire.
const OPEN_TIMEOUT: Duration = Duration::from_secs(300);

/// Ce que Claude Code range sur le disque et que l'application sait lire.
pub trait SessionFiles: Send + Sync + 'static {
    /// La session a été écrite au moins une fois.
    fn exists(&self, root: &Path, session_id: &str) -> bool;
    /// La session s'arrête au milieu d'un tour : elle a été coupée.
    fn ended_mid_turn(&self, root: &Path, session_id: &str) -> bool;
}

pub struct ClaudeSdk {
    /// `node sidecar/claude.mjs`.
    pub launcher: Launcher,
    /// Le Claude Code installé sur la machine : on ne l'embarque pas.
    pub claude: String,
    pub procs: Arc<dyn Procs>,
    pub files: Arc<dyn SessionFiles>,
    /// Demander à chaque fin de tour les pourcentages du forfait (⚠
    /// expérimental, voir `usage.rs`). Éteint pour les bancs de rejeu, qui
    /// n'ont pas cette question dans leurs bandes.
    pub plan_usage: bool,
}

/// Ce qu'on interdit à Claude d'office.
///
/// **`AskUserQuestion`** : l'agent aurait deux façons de poser une question,
/// la sienne et `ask` de l'atelier, qui est celle que le téléphone connaît.
/// **`git push` depuis le shell** : un push passe par l'outil `push`, qui
/// montre à l'humain ce qui part. Une règle de refus tient dans tous les modes,
/// y compris « laisser faire ».
pub const DISALLOWED: [&str; 3] = ["AskUserQuestion", "Bash(git push:*)", "PowerShell(git push:*)"];

/// Un agent que personne ne regarde ne lit pas non plus les fichiers de clés.
const SECRETS: [&str; 2] = ["Read(**/.env*)", "Read(**/.dev.vars*)"];

fn disallowed(alone: bool) -> Vec<&'static str> {
    DISALLOWED.iter().chain(SECRETS.iter().filter(|_| alone)).copied().collect()
}

/// Les serveurs MCP, dans la forme du SDK : un objet par nom.
pub fn mcp_config(servers: &[McpServer]) -> Map<String, Value> {
    servers
        .iter()
        .map(|s| {
            let pairs = |v: &[(String, String)]| -> Map<String, Value> {
                v.iter().map(|(k, x)| (k.clone(), json!(x))).collect()
            };
            let entry = match &s.transport {
                McpTransport::Http { url, headers } => json!({ "type": "http", "url": url, "headers": pairs(headers) }),
                McpTransport::Stdio { command, args, env } => {
                    json!({ "type": "stdio", "command": command, "args": args, "env": pairs(env) })
                }
            };
            (s.name.clone(), entry)
        })
        .collect()
}

struct Turn {
    sink: crate::session::TurnSink,
    /// Un message a été glissé dans ce tour.
    steered: bool,
    /// On a demandé l'arrêt.
    cancelled: bool,
    /// Ce qu'ont coûté les morceaux déjà finis du tour.
    carried: TurnUsage,
}

impl Turn {
    fn new(sink: crate::session::TurnSink) -> Self {
        Self { sink, steered: false, cancelled: false, carried: TurnUsage::default() }
    }
}

#[derive(Default)]
struct State {
    session_id: String,
    model: String,
    effort: Option<String>,
    models: Vec<Model>,
    turn: Option<Turn>,
    translator: Translator,
}

struct Inner {
    peer: Arc<Peer>,
    child: Mutex<Option<Child>>,
    procs: Arc<dyn Procs>,
    host: Arc<dyn Host>,
    state: Mutex<State>,
    /// Nos numéros de demande → l'identifiant de la demande du programme Node.
    asks: Mutex<HashMap<i64, Value>>,
    next_ask: AtomicI64,
    /// Demander les pourcentages du forfait après chaque tour.
    plan_usage: bool,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn add(a: TurnUsage, b: TurnUsage) -> TurnUsage {
    TurnUsage {
        input: a.input + b.input,
        output: a.output + b.output,
        cache_read: a.cache_read + b.cache_read,
        cache_write: a.cache_write + b.cache_write,
    }
}

impl State {
    fn receive(&mut self, host: &Arc<dyn Host>, m: &Value) -> bool {
        if m.get("type").and_then(Value::as_str) == Some("system")
            && m.get("subtype").and_then(Value::as_str) == Some("init")
        {
            if let Some(id) = m.get("session_id").and_then(Value::as_str) {
                self.session_id = id.to_string();
            }
        }
        let kind = m.get("type").and_then(Value::as_str);
        let root = m.get("parent_tool_use_id").is_none_or(Value::is_null);
        if root && self.turn.is_none() && matches!(kind, Some("stream_event" | "assistant")) {
            self.turn = Some(Turn::new(crate::session::TurnSink::new(host, None)));
        }
        // Sans deltas (réponse non diffusée), le résultat porte le texte.
        if root && kind == Some("result") && m["subtype"] == "success"
            && m["is_error"] != true && self.turn.as_ref().is_some_and(|t| t.sink.empty())
        {
            if let Some(text) = m["result"].as_str().filter(|s| !s.is_empty()) {
                let event = crate::Event::Text { text: text.into() };
                self.turn.as_mut().unwrap().sink.record(&event);
                host.event(event);
            }
        }
        for event in self.translator.message(m) {
            if let Some(turn) = &mut self.turn {
                turn.sink.record(&event);
            }
            host.event(event);
        }
        if root && matches!(kind, Some("result" | "bv_error")) {
            if let Some(turn) = self.turn.as_mut() {
                let outcome = if kind == Some("bv_error") {
                    Some(Err(json!({ "message": m.get("error").cloned().unwrap_or(Value::Null) })))
                } else {
                    match ending(m, turn.steered, turn.cancelled) {
                        Ending::Segment(u) => {
                            turn.carried = add(turn.carried, u);
                            None
                        }
                        Ending::Done(mut done) => {
                            done.usage = Some(add(turn.carried, done.usage.unwrap_or_default()));
                            Some(Ok(done))
                        }
                        Ending::Failed(e) => Some(Err(e)),
                    }
                };
                if let Some(outcome) = outcome {
                    let turn = self.turn.take().expect("vérifié");
                    turn.sink.finish(outcome);
                    return true;
                }
            }
        }
        false
    }
}

impl Inner {
    fn handle(&self, msg: Incoming) {
        match msg {
            Incoming::Notification { method, params } if method == "sdk" => {
                self.sdk(params.get("message").unwrap_or(&Value::Null))
            }
            Incoming::Notification { .. } => {}
            Incoming::Request { id, method, params } => self.request(id, &method, params),
        }
    }

    fn sdk(&self, m: &Value) {
        let finished = lock(&self.state).receive(&self.host, m);
        if finished && self.plan_usage {
            self.refresh_limits();
        }
    }

    /// Après un tour, les pourcentages du forfait (⚠ expérimental, voir
    /// `usage.rs`) : demandés sur un fil à part, annoncés s'il y en a.
    fn refresh_limits(&self) {
        // Un compte, une jauge : quatre fils qui finissent leur tour ensemble
        // n'ont pas à poser quatre fois la même question. Une par minute.
        static LAST: AtomicI64 = AtomicI64::new(i64::MIN);
        const GAP_MS: i64 = 60_000;
        let now = crate::clock::ticks();
        let last = LAST.load(Ordering::Relaxed);
        if last != i64::MIN && now - last < GAP_MS {
            return;
        }
        LAST.store(now, Ordering::Relaxed);
        let (peer, host) = (self.peer.clone(), self.host.clone());
        std::thread::spawn(move || {
            if let Ok(v) = peer.request("usage", json!({}), REQUEST_TIMEOUT) {
                let limits = usage::limits_of(v.get("rateLimits").unwrap_or(&Value::Null));
                if !limits.is_empty() {
                    host.event(crate::event::Event::Limits { limits });
                }
            }
        });
    }

    fn ask(&self, id: Value) -> i64 {
        let ours = self.next_ask.fetch_add(1, Ordering::SeqCst);
        lock(&self.asks).insert(ours, id);
        ours
    }

    fn request(&self, id: Value, method: &str, p: Value) {
        match method {
            "can_use_tool" => {
                let name = p.get("toolName").and_then(Value::as_str).unwrap_or("tool");
                let input = p.get("input").cloned().unwrap_or(Value::Null);
                let command = input.get("command").and_then(Value::as_str).map(str::to_string);
                let tool = translate::tool_of(&json!({ "id": "", "name": name, "input": input }));
                let title = p
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| match &tool.brief {
                        Some(b) => format!("{} {b}", tool.title.clone().unwrap_or_default()),
                        None => tool.title.clone().unwrap_or_default(),
                    });
                let ours = self.ask(id.clone());
                let request = Permission {
                    request_id: ours,
                    title,
                    command,
                    tool: Some(name.to_string()),
                    path: ["file_path", "notebook_path", "path"]
                        .iter()
                        .find_map(|k| input.get(k).and_then(Value::as_str))
                        .map(str::to_string),
                    options: vec![
                        PermissionOption { option_id: "allow".into(), name: "Allow".into(), kind: PermissionKind::AllowOnce },
                        PermissionOption { option_id: "deny".into(), name: "Deny".into(), kind: PermissionKind::RejectOnce },
                    ],
                };
                match self.host.permission(&request) {
                    Verdict::Ask => {}
                    Verdict::Grant => {
                        lock(&self.asks).remove(&ours);
                        self.peer.reply(id, json!({ "behavior": "allow" }));
                    }
                    Verdict::Refuse => {
                        lock(&self.asks).remove(&ours);
                        self.peer.reply(
                            id,
                            json!({ "behavior": "deny", "message": "Refused by this workspace's rules (see the situation at the head of your turn)." }),
                        );
                    }
                }
            }
            "elicitation" => {
                let ours = self.ask(id.clone());
                if let Some(answer) = self.host.elicitation(ours, &p) {
                    lock(&self.asks).remove(&ours);
                    self.peer.reply(id, answer);
                }
            }
            other => {
                log::warn!("[claude] demande non traitée : {other}");
                self.peer.reply_err(id, -32601, "method not handled by this client");
            }
        }
    }
}

pub struct ClaudeSession(Arc<Inner>);

impl ClaudeSdk {
    /// Les pourcentages du forfait **sans envoyer de message** (⚠
    /// expérimental, voir `usage.rs`) : une session jetable s'ouvre, répond,
    /// se ferme. Vide si Claude Code ne sait pas (ou plus) le dire.
    pub fn plan_limits(&self, cwd: &str) -> Result<Vec<crate::event::Limit>, String> {
        let host: Arc<dyn Host> = Arc::new(crate::oneshot::Quiet);
        let (started, inner) = self.open_session(
            Start {
                cwd: cwd.into(),
                root: cwd.into(),
                resume: None,
                mcp: vec![],
                config: vec![],
                ephemeral: true,
                only: None,
            },
            host,
        )?;
        let answer = inner.peer.request("usage", json!({}), REQUEST_TIMEOUT);
        started.session.kill_now();
        let v = answer.map_err(|e| error_text(&e))?;
        Ok(usage::limits_of(v.get("rateLimits").unwrap_or(&Value::Null)))
    }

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
        let child = cmd.spawn().map_err(|e| format!("l'agent Claude n'a pas pu démarrer : {e}"))?;
        self.procs.adopt(&child);
        Ok(child)
    }
}

impl Provider for ClaudeSdk {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn start(&self, spec: Start, host: Arc<dyn Host>) -> Result<Started, String> {
        self.open_session(spec, host).map(|(started, _)| started)
    }
}

impl ClaudeSdk {
    fn open_session(&self, spec: Start, host: Arc<dyn Host>) -> Result<(Started, Arc<Inner>), String> {
        let mut child = self.spawn(&spec.cwd)?;
        let stdin = child.stdin.take().ok_or("pas de stdin")?;
        let stdout = child.stdout.take().ok_or("pas de stdout")?;
        let stderr = child.stderr.take().ok_or("pas de stderr")?;
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::warn!("[claude stderr] {line}");
            }
        });

        let peer = Peer::new(stdin, false, format!("claude {}", spec.cwd));
        let wanted = |k: &str| spec.config.iter().find(|(id, _)| id == k).map(|(_, v)| v.clone());
        let inner = Arc::new(Inner {
            peer: peer.clone(),
            child: Mutex::new(Some(child)),
            procs: self.procs.clone(),
            host: host.clone(),
            state: Mutex::new(State {
                session_id: String::new(),
                model: wanted("model").unwrap_or_else(|| "default".into()),
                effort: wanted("effort"),
                models: vec![],
                turn: None,
                translator: Translator::default(),
            }),
            asks: Mutex::new(HashMap::new()),
            next_ask: AtomicI64::new(1),
            plan_usage: self.plan_usage && !spec.ephemeral,
        });
        {
            let me = inner.clone();
            let gone = inner.clone();
            peer.listen(BufReader::new(stdout), move |m| me.handle(m), move || {
                // L'agent est mort : un tour en cours ne finira jamais. On le
                // dit tout de suite plutôt qu'après une demi-heure de silence.
                let turn = lock(&gone.state).turn.take();
                if let Some(turn) = turn {
                    turn.sink.finish(Err(json!("l'agent s'est arrêté en plein tour")));
                }
                host.closed()
            });
        }
        let session = ClaudeSession(inner.clone());
        let fail = |e: String| {
            session.kill();
            e
        };

        let root = Path::new(&spec.root);
        let (resume, fork) = match &spec.resume {
            // Une session jamais écrite (un fil ouvert sans qu'on lui ait rien
            // dit) n'a rien à rouvrir : on part à neuf tout de suite, plutôt
            // que d'essayer, d'échouer, puis de relancer un second processus.
            Some(Resume::Load(id)) if !self.files.exists(root, id) => (None, false),
            Some(Resume::Load(id)) => (Some(id.clone()), false),
            Some(Resume::Fork(id)) => (Some(id.clone()), true),
            None => (None, false),
        };
        let interrupted = !fork && resume.as_deref().is_some_and(|id| self.files.ended_mid_turn(root, id));
        let (model, effort) = {
            let st = lock(&inner.state);
            (st.model.clone(), st.effort.clone())
        };
        let params = |resume: Option<&String>| {
            json!({
                "cwd": spec.cwd,
                "claudePath": self.claude,
                "model": if model == "default" { Value::Null } else { json!(model) },
                "effort": effort,
                "resume": resume,
                "fork": fork,
                "mcpServers": mcp_config(&spec.mcp),
                "disallowedTools": disallowed(spec.only.is_some()),
                "only": spec.only,
                "persist": !spec.ephemeral,
            })
        };

        let resumed = resume.is_some();
        let opened = match peer.request("open", params(resume.as_ref()), OPEN_TIMEOUT) {
            Ok(v) => v,
            // **Une session qui existe ne se remplace pas** : l'échec vient
            // d'ailleurs (délai, moteur qui tombe), et partir à neuf effacerait
            // la mémoire du fil pour une panne passagère.
            Err(e) if resume.as_deref().is_some_and(|id| !fork && self.files.exists(root, id)) => {
                return Err(fail(format!(
                    "La conversation n'a pas pu reprendre sa session ({}). Elle est intacte : réessaie.",
                    error_text(&e)
                )));
            }
            Err(e) if resume.is_some() => {
                // Jamais écrite (un fil ouvert sans qu'on lui ait rien dit) :
                // on repart à neuf, dans un nouveau processus.
                log::warn!("[claude] reprise impossible ({}), nouvelle session", error_text(&e));
                session.kill();

                let fresh = Start { resume: None, ..spec.clone() };
                let (mut started, inner) = self.open_session(fresh, inner.host.clone())?;
                started.lost = Some(if fork { "fork" } else { "load" });
                return Ok((started, inner));
            }
            Err(e) => return Err(fail(format!("Claude ne répond pas : {}", error_text(&e)))),
        };

        let models = models_of(opened.get("models").unwrap_or(&Value::Null));
        let options = {
            let mut st = lock(&inner.state);
            if let Some(id) = opened.get("sessionId").and_then(Value::as_str) {
                if st.session_id.is_empty() {
                    st.session_id = id.to_string();
                }
            }
            st.models = models;
            options_of(&st.models, &st.model, st.effort.as_deref())
        };

        let started = Started {
            session: Arc::new(session),
            resumed,
            interrupted,
            config: options,
            commands: translate::commands_of(opened.get("commands")),
            steer: true,
            lost: None,
        };
        Ok((started, inner))
    }
}

impl Session for ClaudeSession {
    fn session_id(&self) -> String {
        lock(&self.0.state).session_id.clone()
    }

    fn prompt(&self, context: Option<&str>, text: &str) -> Result<Receiver<TurnOutcome>, String> {
        let (tx, rx) = channel();
        {
            let mut st = lock(&self.0.state);
            if st.turn.is_some() {
                return Err("un tour est déjà en cours".into());
            }
            st.turn = Some(Turn::new(crate::session::TurnSink::new(&self.0.host, Some(tx))));
        }
        self.0.peer.touch();
        match self.0.peer.request("prompt", json!({ "text": text, "context": context }), REQUEST_TIMEOUT) {
            Ok(_) => Ok(rx),
            Err(e) => {
                if let Some(turn) = lock(&self.0.state).turn.take_if(|t| !t.sink.spontaneous()) {
                    turn.sink.finish(Err(e));
                }
                Ok(rx)
            }
        }
    }

    fn steer(&self, text: &str) -> Result<Steered, String> {
        if lock(&self.0.state).turn.is_none() {
            return Ok(Steered::PromptRequired);
        }
        let v = self
            .0
            .peer
            .request("steer", json!({ "text": text }), REQUEST_TIMEOUT)
            .map_err(|e| error_text(&e))?;
        if v.get("outcome").and_then(Value::as_str) == Some("injected") {
            if let Some(t) = lock(&self.0.state).turn.as_mut() {
                t.steered = true;
            }
            Ok(Steered::Injected)
        } else {
            Ok(Steered::PromptRequired)
        }
    }

    fn cancel(&self) -> Result<(), String> {
        if let Some(t) = lock(&self.0.state).turn.as_mut() {
            t.cancelled = true;
        }
        let (id, rx) = self.0.peer.start("interrupt", json!({}))?;
        let peer = self.0.peer.clone();
        std::thread::spawn(move || {
            if rx.recv_timeout(REQUEST_TIMEOUT).is_err() {
                peer.forget(id);
            }
        });
        Ok(())
    }

    fn set_config(&self, id: &str, value: &str) -> Result<Vec<ConfigOption>, String> {
        match id {
            "model" => {
                self.0
                    .peer
                    .request("set_model", json!({ "model": value }), REQUEST_TIMEOUT)
                    .map_err(|e| error_text(&e))?;
                let mut st = lock(&self.0.state);
                st.model = value.to_string();
                // L'effort suit s'il n'existe pas chez le nouveau modèle.
                let keeps = st
                    .models
                    .iter()
                    .find(|m| m.value == value)
                    .is_some_and(|m| st.effort.as_ref().is_some_and(|e| m.efforts.contains(e)));
                if !keeps {
                    st.effort = None;
                }
            }
            "effort" => {
                self.0
                    .peer
                    .request("set_effort", json!({ "effort": value }), REQUEST_TIMEOUT)
                    .map_err(|e| error_text(&e))?;
                lock(&self.0.state).effort = Some(value.to_string());
            }
            // Le mode d'autorisation se lit chez l'hôte à chaque demande.
            _ => {}
        }
        let st = lock(&self.0.state);
        Ok(options_of(&st.models, &st.model, st.effort.as_deref()))
    }

    fn answer_permission(&self, request_id: i64, option_id: Option<&str>) -> Result<(), String> {
        let id = lock(&self.0.asks)
            .remove(&request_id)
            .ok_or("cette demande n'attend plus de réponse")?;
        let answer = match option_id {
            Some("allow") => json!({ "behavior": "allow" }),
            Some(_) => json!({ "behavior": "deny", "message": "The user declined this tool call." }),
            // Fermé sans choisir : on arrête le tour plutôt que de le laisser
            // contourner.
            None => json!({ "behavior": "deny", "message": "The user dismissed this request.", "interrupt": true }),
        };
        self.0.peer.reply(id, answer);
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
        lock(&self.0.child).as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)))
    }

    fn busy(&self) -> bool {
        self.0.peer.busy() || lock(&self.0.state).turn.is_some()
    }

    fn kill(&self) {
        let _ = self.0.peer.notify("close", Value::Null);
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
        if let Some(turn) = lock(&self.0.state).turn.take_if(|t| !t.sink.spontaneous()) {
            turn.sink.finish(Err(json!("tour sans réponse")));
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
    fn les_sous_agents_reveillent_le_parent_apres_la_reponse() {
        let log = Arc::new(crate::session::TurnLog::default());
        let host: Arc<dyn Host> = log.clone();
        let (tx, rx) = channel();
        let mut st = State::default();
        st.turn = Some(Turn::new(crate::session::TurnSink::new(&host, Some(tx))));
        let delta = |text| json!({"type":"stream_event","event":{
            "type":"content_block_delta","delta":{"type":"text_delta","text":text}
        }});
        let result = json!({"type":"result","subtype":"success","stop_reason":"end_turn",
            "usage":{"input_tokens":7,"output_tokens":2}});
        st.receive(&host, &delta("Trois relevés en cours"));
        assert!(st.receive(&host, &result));
        assert!(rx.recv().unwrap().is_ok());
        let mut child = delta("privé");
        child["parent_tool_use_id"] = json!("sous-agent");
        st.receive(&host, &child);
        st.receive(&host, &result);
        assert!(st.turn.is_none());
        for text in ["un", "deux", "réponse finale"] {
            st.receive(&host, &json!({"type":"system","subtype":"task_notification"}));
            st.receive(&host, &delta(text));
            st.receive(&host, &delta("!"));
            assert!(st.turn.is_some());
            assert!(st.receive(&host, &result));
        }
        st.receive(&host, &delta("suite"));
        assert!(st.receive(&host, &json!({"type":"bv_error","error":"coupure"})));
        assert_eq!(*log.starts.lock().unwrap(), [false, true, true, true, true]);
        let ends = log.ends.lock().unwrap();
        assert_eq!(ends.len(), 5);
        assert_eq!(ends[3].1, "réponse finale!");
        assert_eq!(ends[3].2.as_ref().unwrap().usage.unwrap().input, 7);
        assert!(ends[4].2.is_err());
    }

    #[test]
    fn les_serveurs_mcp_par_nom() {
        let c = mcp_config(&[McpServer {
            name: "better-vibes".into(),
            transport: McpTransport::Http { url: "http://x".into(), headers: vec![] },
        }]);
        assert_eq!(c["better-vibes"]["type"], "http");
        assert_eq!(c["better-vibes"]["url"], "http://x");
    }
}
