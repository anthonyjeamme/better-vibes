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

fn scrub(raw: &str, work: &Path) -> String {
    let mut out = raw.to_string();
    let mut swap = |from: &str, to: &str| {
        if from.len() > 3 {
            // Le chemin tel quel, avec ses barres doublées (JSON), et à l'endroit.
            for v in [from.to_string(), from.replace('\\', "\\\\"), from.replace('\\', "/")] {
                out = out.replace(&v, to);
            }
        }
    };
    swap(&work.to_string_lossy(), "<workspace>");
    // Le dossier de travail tel que Claude Code le range (`C--Users-…`).
    swap(&agents::history::claude::encode(work), "<workspace-encoded>");
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        swap(&home.to_string_lossy(), "<home>");
    }
    // Le nom d'utilisateur, même découpé au milieu d'un chemin par le flux.
    for var in ["USERNAME", "USER"] {
        if let Some(name) = std::env::var(var).ok().filter(|n| n.len() > 2) {
            out = out.replace(&name, "user");
        }
    }
    // Toute adresse électronique : elle peut venir des instructions de
    // l'humain, que le modèle reprend dans un résumé.
    out = emails_out(&out);
    // L'adresse du compte, où qu'elle apparaisse.
    let key = "\"email\":\"";
    let mut pos = 0;
    while let Some(i) = out[pos..].find(key) {
        let start = pos + i + key.len();
        let Some(len) = out[start..].find('"') else { break };
        out.replace_range(start..start + len, "user@example.invalid");
        pos = start + "user@example.invalid".len();
    }
    out
}

/// Remplace tout ce qui ressemble à une adresse électronique.
fn emails_out(s: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '%' | '+' | '-');
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' {
            let mut a = out.len();
            while a > 0 && out[..a].chars().last().is_some_and(word) {
                a -= out[..a].chars().last().unwrap().len_utf8();
            }
            let mut b = i + 1;
            while b < chars.len() && word(chars[b]) {
                b += 1;
            }
            let domain: String = chars[i + 1..b].iter().collect();
            if a < out.len() && domain.contains('.') {
                out.truncate(a);
                out.push_str("user@example.invalid");
                i = b;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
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
        "model_change" => {
            let (first, second) = if which == "codex" { ("gpt-6-luna", "gpt-5.6-luna") } else { ("haiku", "sonnet") };
            format!("{:?}", testkit::model_change(p.as_ref(), &cwd, first, second).turns)
        }
        other => panic!("scénario inconnu : {other}"),
    };
    println!("{scenario} : {summary}");

    let raw = std::fs::read_to_string(&tape).expect("bande");
    std::fs::write(&tape, scrub(&raw, &work)).unwrap();
    println!("bande : {} ({} lignes)", tape.display(), raw.lines().count());
}
