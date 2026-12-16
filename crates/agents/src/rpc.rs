//! JSON-RPC en lignes, sur l'entrée et la sortie d'un processus.
//!
//! Commun à ACP et à Codex : les deux parlent JSON-RPC, une ligne par message.
//! Seule différence, Codex se passe du champ `"jsonrpc": "2.0"`.
//!
//! **L'écriture passe par une file et un fil à elle.** Une écriture de tuyau
//! n'a pas de délai d'attente : elle rend la main quand le lecteur d'en face a
//! consommé. Écrire depuis la boucle de lecture — répondre à une demande de
//! fichier, par exemple — c'était risquer l'interblocage à deux tuyaux :
//! l'agent attend qu'on lise sa sortie pendant qu'on attend qu'il lise son
//! entrée. Déposer dans une file ne bloque jamais, donc la boucle de lecture ne
//! cesse jamais de vider la sortie. La file est sans borne, délibérément : une
//! file qui gonfle est le symptôme d'un agent mort, et un agent mort se tue.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::clock::ticks;

pub type Reply = Result<Value, Value>;

/// Un message reçu qui n'est pas une réponse.
#[derive(Debug, Clone)]
pub enum Incoming {
    /// Une demande de l'agent : il attend qu'on réponde avec cet `id`, tel
    /// quel — nombre ou texte, on ne le réécrit pas.
    Request { id: Value, method: String, params: Value },
    Notification { method: String, params: Value },
}

pub struct Peer {
    out: Sender<Value>,
    next_id: AtomicI64,
    pending: Mutex<HashMap<i64, SyncSender<Reply>>>,
    touched: Arc<AtomicI64>,
    jsonrpc: bool,
    tape: Option<Tape>,
}

/// L'enregistrement d'une session, pour la rejouer en test.
///
/// Quand `BV_AGENTS_TAPE` nomme un fichier, chaque message échangé avec
/// l'agent y est ajouté, une ligne par message : `{"dir":"out"|"in","frame":…}`.
/// Le rejoueur (`replay.rs`) relit ces lignes et tient le rôle de l'agent.
#[derive(Clone)]
pub struct Tape(Arc<Mutex<std::fs::File>>);

impl Tape {
    /// Seulement avec l'option `testkit` : l'application livrée n'enregistre
    /// jamais rien, quelle que soit son environnement.
    #[cfg(feature = "testkit")]
    fn from_env() -> Option<Tape> {
        let path = std::env::var_os("BV_AGENTS_TAPE")?;
        let file = std::fs::OpenOptions::new().create(true).append(true).open(path).ok()?;
        Some(Tape(Arc::new(Mutex::new(file))))
    }

    #[cfg(not(feature = "testkit"))]
    fn from_env() -> Option<Tape> {
        None
    }

    #[cfg_attr(not(feature = "testkit"), allow(dead_code))]
    fn write(&self, dir: &str, frame: &Value) {
        let line = json!({ "dir": dir, "frame": frame }).to_string();
        let mut f = lock(&self.0);
        let _ = writeln!(f, "{line}");
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Peer {
    /// Branche le fil d'écriture sur `stdin`. La lecture se branche à part,
    /// avec [`Peer::listen`], une fois que celui qui traite les messages a de
    /// quoi répondre.
    pub fn new(stdin: impl Write + Send + 'static, jsonrpc: bool, who: String) -> Arc<Peer> {
        let (tx, rx) = channel::<Value>();
        let mut stdin = stdin;
        let tape = Tape::from_env();
        // Un processus de plus sur la bande : le rejeu en joue un par segment.
        if let Some(t) = &tape {
            t.write("start", &json!(who));
        }
        let out_tape = tape.clone();
        std::thread::spawn(move || {
            for msg in rx {
                let Ok(mut line) = serde_json::to_string(&msg) else { continue };
                if let Some(t) = &out_tape {
                    t.write("out", &msg);
                }
                line.push('\n');
                if stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).is_err() {
                    break;
                }
            }
            log::info!("[agents] fil d'écriture terminé pour {who}");
        });
        Arc::new(Peer {
            out: tx,
            next_id: AtomicI64::new(1),
            pending: Mutex::new(HashMap::new()),
            touched: Arc::new(AtomicI64::new(ticks())),
            jsonrpc,
            tape,
        })
    }

    /// La boucle de lecture, sur son propre fil. `handle` reçoit tout ce qui
    /// n'est pas une réponse ; `closed` est appelé une fois la sortie fermée.
    pub fn listen(
        self: &Arc<Self>,
        stdout: impl BufRead + Send + 'static,
        mut handle: impl FnMut(Incoming) + Send + 'static,
        closed: impl FnOnce() + Send + 'static,
    ) {
        let me = self.clone();
        std::thread::spawn(move || {
            for line in stdout.lines() {
                let Ok(line) = line else { break };
                me.touch();
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(line) else {
                    let head: String = line.chars().take(200).collect();
                    log::warn!("[agents] ligne non-JSON : {head}");
                    continue;
                };
                if let Some(t) = &me.tape {
                    t.write("in", &msg);
                }
                match me.dispatch(msg) {
                    Some(incoming) => handle(incoming),
                    None => {}
                }
            }
            // Plus rien n'arrivera : ceux qui attendent une réponse l'apprennent
            // tout de suite plutôt qu'au bout de leur délai.
            for (_, tx) in lock(&me.pending).drain() {
                let _ = tx.send(Err(json!("l'agent s'est arrêté")));
            }
            closed();
        });
    }

    /// Range une réponse, ou rend ce qui n'en est pas une.
    pub(crate) fn dispatch(&self, msg: Value) -> Option<Incoming> {
        let id = msg.get("id").cloned().filter(|v| !v.is_null());
        let method = msg.get("method").and_then(Value::as_str).map(str::to_string);
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match (id, method) {
            (Some(id), Some(method)) => Some(Incoming::Request { id, method, params }),
            (None, Some(method)) => Some(Incoming::Notification { method, params }),
            (Some(id), None) => {
                if let Some(tx) = id.as_i64().and_then(|n| lock(&self.pending).remove(&n)) {
                    let reply = match msg.get("error") {
                        Some(err) => Err(err.clone()),
                        None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = tx.send(reply);
                }
                None
            }
            (None, None) => None,
        }
    }

    fn frame(&self, mut msg: Value) -> Value {
        if self.jsonrpc {
            msg["jsonrpc"] = json!("2.0");
        }
        msg
    }

    fn send(&self, msg: Value) -> Result<(), String> {
        let msg = self.frame(msg);
        self.out
            .send(msg)
            .map_err(|_| "l'agent ne reçoit plus (fil d'écriture fermé)".to_string())
    }

    /// Envoie une requête et rend de quoi attendre sa réponse, **sans
    /// attendre**. L'appelant attend hors de ses verrous.
    pub fn start(&self, method: &str, params: Value) -> Result<(i64, Receiver<Reply>), String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        lock(&self.pending).insert(id, tx);
        if let Err(e) = self.send(json!({ "id": id, "method": method, "params": params })) {
            lock(&self.pending).remove(&id);
            return Err(e);
        }
        Ok((id, rx))
    }

    /// Requête complète : envoyer, attendre au plus `timeout`.
    pub fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, Value> {
        let (id, rx) = self.start(method, params).map_err(Value::String)?;
        match rx.recv_timeout(timeout) {
            Ok(r) => r,
            Err(_) => {
                self.forget(id);
                Err(json!(format!("pas de réponse de l'agent à `{method}`")))
            }
        }
    }

    /// On n'attend plus cette réponse.
    pub fn forget(&self, id: i64) {
        lock(&self.pending).remove(&id);
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let msg = if params.is_null() {
            json!({ "method": method })
        } else {
            json!({ "method": method, "params": params })
        };
        self.send(msg)
    }

    pub fn reply(&self, id: Value, result: Value) {
        let _ = self.send(json!({ "id": id, "result": result }));
    }

    pub fn reply_err(&self, id: Value, code: i64, message: &str) {
        let _ = self.send(json!({ "id": id, "error": { "code": code, "message": message } }));
    }

    /// Une requête de notre part attend encore sa réponse.
    pub fn busy(&self) -> bool {
        !lock(&self.pending).is_empty()
    }

    pub fn last_heard(&self) -> i64 {
        self.touched.load(Ordering::Relaxed)
    }

    pub fn touch(&self) {
        self.touched.store(ticks(), Ordering::Relaxed);
    }
}

/// Le texte lisible d'une erreur JSON-RPC, ou de ce qui en tient lieu.
pub fn error_text(e: &Value) -> String {
    match e {
        Value::String(s) => s.clone(),
        _ => e
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn une_reponse_trouve_qui_l_attend() {
        let peer = Peer::new(std::io::sink(), false, "test".into());
        let (id, rx) = peer.start("ping", Value::Null).unwrap();
        assert!(peer.busy());
        assert!(peer.dispatch(json!({ "id": id, "result": { "ok": true } })).is_none());
        assert_eq!(rx.recv().unwrap().unwrap(), json!({ "ok": true }));
        assert!(!peer.busy());
    }

    #[test]
    fn une_demande_garde_son_identifiant() {
        let peer = Peer::new(std::io::sink(), false, "test".into());
        match peer.dispatch(json!({ "id": 0, "method": "item/x", "params": {} })) {
            Some(Incoming::Request { id, method, .. }) => {
                assert_eq!(id, json!(0));
                assert_eq!(method, "item/x");
            }
            other => panic!("{other:?}"),
        }
    }
}
