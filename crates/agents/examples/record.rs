//! Enregistre un scénario **pour de vrai**, pour le rejouer ensuite en test.
//!
//! `cargo run --example record -- <claude|codex> <scénario> <dossier des bandes>`
//!
//! Variables : `CLAUDE_BRIDGE` (sidecar/claude.mjs), `CLAUDE_EXE`,
//! `CODEX_LAUNCH` (`node|…/codex.js`), `RECORD_WORKDIR` (un dossier vide où
//! l'agent travaille).
//!
//! La bande sort dans `<dossier>/<fournisseur>_<scénario>.ndjson`, **nettoyée** :
//! le dossier personnel, le dossier de travail et l'adresse du compte sont
//! remplacés, pour qu'elle puisse entrer dans le dépôt.
//!
//! Chaque enregistrement coûte de vrais tours : on les garde courts.

use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;

use agents::claude::{ClaudeSdk, SessionFiles};
use agents::codex::Codex;
use agents::testkit;
use agents::{Launcher, Procs, Provider};

struct Plain;
impl Procs for Plain {
    fn prepare(&self, _: &mut Command) {}
    fn adopt(&self, _: &Child) {}
    fn kill(&self, mut child: Child) {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Les sessions Claude, lues sur le disque comme l'application le fait.
struct Disk;
impl SessionFiles for Disk {
    fn exists(&self, root: &Path, id: &str) -> bool {
        agents::history::exists(&agents::history::Homes::detect(), agents::history::CLAUDE, root, id)
    }
    fn ended_mid_turn(&self, root: &Path, id: &str) -> bool {
        agents::history::ended_mid_turn(&agents::history::Homes::detect(), agents::history::CLAUDE, root, id)
    }
}

fn provider(which: &str) -> Box<dyn Provider> {
    match which {
        "codex" => {
            let raw = std::env::var("CODEX_LAUNCH").expect("CODEX_LAUNCH");
            let mut parts = raw.split('|');
            Box::new(Codex {
                launcher: Launcher {
                    program: parts.next().unwrap().into(),
                    args: parts.map(str::to_string).collect(),
                    env: vec![],
                },
                procs: Arc::new(Plain),
            })
        }
        _ => Box::new(ClaudeSdk {
            launcher: Launcher {
                program: "node".into(),
                args: vec![std::env::var("CLAUDE_BRIDGE").expect("CLAUDE_BRIDGE")],
                env: vec![],
            },
            claude: std::env::var("CLAUDE_EXE").expect("CLAUDE_EXE"),
            procs: Arc::new(Plain),
            files: Arc::new(Disk),
            plan_usage: false,
        }),
    }
}

/// Une commande qui dure, pour avoir le temps de couper.
fn slow() -> &'static str {
    if cfg!(windows) {
        "ping -n 30 127.0.0.1"
    } else {
        "sleep 30"
    }
}

/// Ce qui est personnel ici : la machine, plus le dossier de travail (sous
/// ses deux écritures, telle quelle et telle que Claude Code la range).
fn personal(work: &Path) -> agents::scrub::Personal {
    let mut p = agents::scrub::Personal::of_this_machine();
    p.paths.insert(0, (work.to_string_lossy().to_string(), "<workspace>".into()));
    p.paths.insert(1, (agents::history::claude::encode(work), "<workspace-encoded>".into()));
    p
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    // `record scrub <bande>…` : renettoie des bandes déjà enregistrées.
    if a.first().map(String::as_str) == Some("scrub") {
        let p = agents::scrub::Personal::of_this_machine();
        for f in &a[1..] {
            let raw = std::fs::read_to_string(f).expect("bande");
            let clean = agents::scrub::tape(&raw, &p);
            let left = agents::scrub::leaks(&clean, &p);
            std::fs::write(f, &clean).unwrap();
            println!("{f} : {}", if left.is_empty() { "propre".to_string() } else { format!("RESTE {left:?}") });
        }
        return;
    }
    let (which, scenario, dir) = (a[0].as_str(), a[1].as_str(), PathBuf::from(&a[2]));
    let work = PathBuf::from(std::env::var("RECORD_WORKDIR").expect("RECORD_WORKDIR"));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();
    let cwd = work.to_string_lossy().to_string();
    let tape = dir.join(format!("{which}_{scenario}.ndjson"));
    let _ = std::fs::remove_file(&tape);
    std::fs::create_dir_all(&dir).unwrap();
    std::env::set_var("BV_AGENTS_TAPE", &tape);

    let p = provider(which);
    let summary = match scenario {
        "simple" => format!("{:?}", testkit::simple(p.as_ref(), &cwd).turns),
        "denied" => format!("{:?}", testkit::denied(p.as_ref(), &cwd).turns),
        "steer_during_permission" => {
            let r = testkit::steer_during_permission(p.as_ref(), &cwd);
            format!("{:?} — {}", r.turns, r.text)
        }
        "interrupt" => format!("{:?}", testkit::interrupt(p.as_ref(), &cwd, slow()).turns),
        "crash_resume" => {
            let second = provider(which);
            let (a, b) = testkit::crash_resume(p.as_ref(), second.as_ref(), &cwd);
            format!("{:?} / {:?} — {}", a.turns, b.turns, b.text)
        }
        "compaction" => format!("{:?}", testkit::compaction(p.as_ref(), &cwd).turns),
        "resume_missing" => {
            let r = testkit::resume_missing(p.as_ref(), &cwd);
            format!("{:?} — perdu : {:?}", r.turns, r.lost)
        }
        "elicitation" => {
            let server = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("mcp-elicit.mjs");
            let r = testkit::elicitation(p.as_ref(), &cwd, &server.to_string_lossy());
            format!("{:?} — {}", r.turns, r.text)
        }
        "steer_trusted" => {
            let r = testkit::steer_trusted(p.as_ref(), &cwd, slow());
            format!("{:?} — {}", r.turns, r.text)
        }
        "trusted_rules" => {
            let r = testkit::trusted_rules(p.as_ref(), &cwd);
            format!("{:?} — {}", r.turns, r.text)
        }
        "model_change" => {
            let (first, second) = if which == "codex" { ("gpt-6-luna", "gpt-5.6-luna") } else { ("haiku", "sonnet") };
            format!("{:?}", testkit::model_change(p.as_ref(), &cwd, first, second).turns)
        }
        other => panic!("scénario inconnu : {other}"),
    };
    println!("{scenario} : {summary}");

    let raw = std::fs::read_to_string(&tape).expect("bande");
    let p = personal(&work);
    let clean = agents::scrub::tape(&raw, &p);
    let left = agents::scrub::leaks(&clean, &p);
    assert!(left.is_empty(), "il reste du personnel dans la bande : {left:?}");
    std::fs::write(&tape, clean).unwrap();
    println!("bande : {} ({} lignes)", tape.display(), raw.lines().count());
}
