//! Un tour Codex pour de vrai, hors de l'application.
//!
//! `cargo run --example codex_once -- <dossier> "<message>" [modèle] [effort]`
//!
//! Lance `codex app-server` (via `CODEX_LAUNCH`, sinon `codex`), ouvre un fil
//! dans le dossier, envoie le message, imprime les événements et la fin du
//! tour. Les autorisations sont refusées : c'est un banc, pas un agent.

use std::process::{Child, Command};
use std::sync::Arc;

use agents::codex::Codex;
use agents::{Event, Host, Launcher, Permission, Procs, Provider, Start, Verdict};
use serde_json::{json, Value};

struct Plain;
impl Procs for Plain {
    fn prepare(&self, _: &mut Command) {}
    fn adopt(&self, _: &Child) {}
    fn kill(&self, mut child: Child) {
        let _ = child.kill();
        let _ = child.wait();
    }
}

struct Print;
impl Host for Print {
    fn event(&self, e: Event) {
        println!("événement {}", serde_json::to_string(&e).unwrap());
    }
    fn permission(&self, p: &Permission) -> Verdict {
        println!("autorisation demandée : {}", serde_json::to_string(p).unwrap());
        Verdict::Refuse
    }
    fn elicitation(&self, _: i64, _: &Value) -> Option<Value> {
        Some(json!({ "action": "decline" }))
    }
    fn closed(&self) {
        println!("codex s'est arrêté");
    }
    fn trusted(&self) -> bool {
        std::env::var_os("CODEX_TRUSTED").is_some()
    }
}

fn launcher() -> Launcher {
    let raw = std::env::var("CODEX_LAUNCH").unwrap_or_else(|_| "codex".into());
    let mut parts = raw.split('|');
    Launcher {
        program: parts.next().unwrap().into(),
        args: parts.map(str::to_string).collect(),
        env: vec![],
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dir = args.first().cloned().unwrap_or_else(|| ".".into());
    let text = args.get(1).cloned().unwrap_or_else(|| "Réponds seulement : ok".into());
    let mut config = vec![];
    if let Some(m) = args.get(2) {
        config.push(("model".to_string(), m.clone()));
    }
    if let Some(e) = args.get(3) {
        config.push(("effort".to_string(), e.clone()));
    }
    let codex = Codex { launcher: launcher(), procs: Arc::new(Plain) };
    let started = codex
        .start(
            Start {
                cwd: dir.clone(),
                root: dir,
                resume: std::env::var("CODEX_RESUME").ok().map(agents::Resume::Load),
                mcp: vec![],
                config,
                trusted: false,
                ephemeral: false,
            },
            Arc::new(Print),
        )
        .expect("démarrage");
    println!("fil {} · reprise {} · réglages {}", started.session.session_id(), started.resumed,
        serde_json::to_string(&started.config).unwrap().chars().take(300).collect::<String>());
    let rx = started.session.prompt(Some("(contexte de test)"), &text).expect("tour");
    let end = rx.recv().expect("fin du tour");
    println!("fin {}", serde_json::to_string(&end).unwrap());
    started.session.kill();
    std::thread::sleep(std::time::Duration::from_millis(300));
}
