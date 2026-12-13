//! Un tour Claude pour de vrai, par ACP, hors de l'application.
//!
//! `cargo run --example claude_once -- <dossier> <adaptateur index.js> <claude.exe> "<message>" [modèle]`
//!
//! Le banc de non-régression du branchement Claude : démarrage, réglage du
//! modèle, un tour, ses événements, sa fin. Les autorisations sont refusées.

use std::path::Path;
use std::process::{Child, Command};
use std::sync::Arc;

use agents::acp::{ClaudeAcp, SessionFiles};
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

struct NoFiles;
impl SessionFiles for NoFiles {
    fn exists(&self, _: &Path, _: &str) -> bool {
        false
    }
    fn ended_mid_turn(&self, _: &Path, _: &str) -> bool {
        false
    }
}

struct Print;
impl Host for Print {
    fn event(&self, e: Event) {
        let line = serde_json::to_string(&e).unwrap();
        println!("événement {}", line.chars().take(300).collect::<String>());
    }
    fn permission(&self, p: &Permission) -> Verdict {
        println!("autorisation demandée : {}", serde_json::to_string(p).unwrap());
        Verdict::Refuse
    }
    fn elicitation(&self, _: i64, _: &Value) -> Option<Value> {
        Some(json!({ "action": "decline" }))
    }
    fn closed(&self) {
        println!("l'agent s'est arrêté");
    }
    fn trusted(&self) -> bool {
        false
    }
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let (dir, script, engine, text) = (&a[0], &a[1], &a[2], &a[3]);
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    let claude = ClaudeAcp {
        launcher: Launcher {
            program: node.into(),
            args: vec![script.clone()],
            env: vec![("CLAUDE_CODE_EXECUTABLE".into(), engine.clone())],
        },
        procs: Arc::new(Plain),
        files: Arc::new(NoFiles),
    };
    let config = a.get(4).map(|m| vec![("model".to_string(), m.clone())]).unwrap_or_default();
    let started = claude
        .start(
            Start { cwd: dir.clone(), root: dir.clone(), resume: None, mcp: vec![], config, trusted: false },
            Arc::new(Print),
        )
        .expect("démarrage");
    let model = started.config.iter().find(|o| o.id == "model");
    println!(
        "session {} · steer {} · modèle {:?} parmi {:?}",
        started.session.session_id(),
        started.steer,
        model.and_then(|m| m.current_value.clone()),
        model.map(|m| m.options.iter().map(|c| c.value.clone()).collect::<Vec<_>>())
    );
    let rx = started.session.prompt(Some("(contexte de test)"), text).expect("tour");
    let end = rx.recv().expect("fin du tour");
    println!("fin {}", serde_json::to_string(&end).unwrap());
    started.session.kill_now();
}
