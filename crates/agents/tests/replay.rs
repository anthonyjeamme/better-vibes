//! Les scénarios de `testkit`, rejoués contre des sessions réelles
//! enregistrées (`tests/tapes/*.ndjson`, voir `examples/record.rs`).
//!
//! Le faux agent `replay-agent` tient le rôle de Claude (le pont Node) ou de
//! Codex (`app-server`) : il attend chaque message que la brique envoie, dans
//! l'ordre enregistré, et rend ce que l'agent avait répondu. Un message de
//! travers et le rejeu s'arrête — le test casse en disant lequel.
//!
//! Une bande absente est un test sauté, pas un test réussi : il le dit.

use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;

use agents::claude::{ClaudeSdk, SessionFiles};
use agents::codex::Codex;
use agents::testkit::{self, Run, Seen};
use agents::{Event, Launcher, Phase, Procs, Provider, ToolStatus, TurnOutcome};

struct Plain;
impl Procs for Plain {
    fn prepare(&self, _: &mut Command) {}
    fn adopt(&self, _: &Child) {}
    fn kill(&self, mut child: Child) {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Au rejeu, une session enregistrée existe toujours, et ne s'est pas coupée.
struct Recorded;
impl SessionFiles for Recorded {
    fn exists(&self, _: &Path, _: &str) -> bool {
        true
    }
    fn ended_mid_turn(&self, _: &Path, _: &str) -> bool {
        false
    }
}

fn tape(name: &str) -> Option<PathBuf> {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("tapes").join(format!("{name}.ndjson"));
    if p.is_file() {
        Some(p)
    } else {
        eprintln!("bande absente, test sauté : {}", p.display());
        None
    }
}

fn launcher(tape: &Path, segment: usize) -> Launcher {
    Launcher {
        program: env!("CARGO_BIN_EXE_replay-agent").into(),
        args: vec![tape.to_string_lossy().to_string(), segment.to_string()],
        env: vec![],
    }
}

fn provider(which: &str, tape: &Path, segment: usize) -> Box<dyn Provider> {
    match which {
        "codex" => Box::new(Codex { launcher: launcher(tape, segment), procs: Arc::new(Plain) }),
        _ => Box::new(ClaudeSdk {
            launcher: launcher(tape, segment),
            claude: "claude".into(),
            procs: Arc::new(Plain),
            files: Arc::new(Recorded),
            plan_usage: false,
        }),
    }
}

fn cwd() -> String {
    std::env::temp_dir().to_string_lossy().to_string()
}

fn ok(t: &TurnOutcome) -> &agents::TurnDone {
    t.as_ref().unwrap_or_else(|e| panic!("le tour a échoué : {e}"))
}

fn tools(run: &Run) -> Vec<agents::Tool> {
    run.seen
        .iter()
        .filter_map(|s| match s {
            Seen::Event(Event::Tool(t)) => Some(t.clone()),
            _ => None,
        })
        .collect()
}

fn permissions(run: &Run) -> usize {
    run.seen.iter().filter(|s| matches!(s, Seen::Permission(_))).count()
}

macro_rules! both {
    ($name:ident, $body:expr) => {
        mod $name {
            use super::*;
            #[test]
            fn claude() {
                ($body)("claude")
            }
            #[test]
            fn codex() {
                ($body)("codex")
            }
        }
    };
}

both!(simple, |which: &str| {
    let Some(t) = tape(&format!("{which}_simple")) else { return };
    let run = testkit::simple(provider(which, &t, 0).as_ref(), &cwd());
    let done = ok(&run.turns[0]);
    assert!(run.text.to_lowercase().contains("ok"), "texte : {:?}", run.text);
    assert!(done.usage.is_some(), "un tour rend ce qu'il a coûté");
    assert!(!run.session_id.is_empty(), "la session a un identifiant");
});

both!(denied, |which: &str| {
    let Some(t) = tape(&format!("{which}_denied")) else { return };
    let run = testkit::denied(provider(which, &t, 0).as_ref(), &cwd());
    ok(&run.turns[0]);
    assert!(permissions(&run) >= 1, "l'écriture a demandé une autorisation");
    assert!(
        tools(&run).iter().all(|t| t.status != Some(ToolStatus::Completed) || !t.shell),
        "aucune commande refusée ne s'est terminée comme réussie"
    );
});

both!(steer_during_permission, |which: &str| {
    let Some(t) = tape(&format!("{which}_steer_during_permission")) else { return };
    let run = testkit::steer_during_permission(provider(which, &t, 0).as_ref(), &cwd());
    ok(&run.turns[0]);
    assert!(run.text.starts_with("[Injected]"), "le message s'est glissé dans le tour : {}", run.text);
    assert!(run.text.to_lowercase().contains("annul"), "l'agent a lu le message glissé : {}", run.text);
});

both!(interrupt, |which: &str| {
    let Some(t) = tape(&format!("{which}_interrupt")) else { return };
    let run = testkit::interrupt(provider(which, &t, 0).as_ref(), &cwd(), "");
    assert_eq!(ok(&run.turns[0]).stop_reason, "cancelled");
});

both!(crash_resume, |which: &str| {
    let Some(t) = tape(&format!("{which}_crash_resume")) else { return };
    let (first, second) = (provider(which, &t, 0), provider(which, &t, 1));
    let (a, b) = testkit::crash_resume(first.as_ref(), second.as_ref(), &cwd());
    ok(&a.turns[0]);
    ok(&b.turns[0]);
    assert_eq!(a.session_id, b.session_id, "la reprise rouvre la même session");
    assert!(b.text.to_lowercase().contains("ananas"), "la session reprise se souvient : {}", b.text);
});

both!(compaction, |which: &str| {
    let Some(t) = tape(&format!("{which}_compaction")) else { return };
    let run = testkit::compaction(provider(which, &t, 0).as_ref(), &cwd());
    ok(&run.turns[0]);
    ok(&run.turns[1]);
    let phases: Vec<Phase> = run
        .seen
        .iter()
        .filter_map(|s| match s {
            Seen::Event(Event::Compaction { state, .. }) => Some(*state),
            _ => None,
        })
        .collect();
    assert!(phases.contains(&Phase::Running) && phases.contains(&Phase::Done), "compactage annoncé puis fini : {phases:?}");
});

both!(model_change, |which: &str| {
    let Some(t) = tape(&format!("{which}_model_change")) else { return };
    let (first, second) = if which == "codex" { ("gpt-6-luna", "gpt-5.6-luna") } else { ("haiku", "sonnet") };
    let run = testkit::model_change(provider(which, &t, 0).as_ref(), &cwd(), first, second);
    ok(&run.turns[0]);
    ok(&run.turns[1]);
});

/// Les limites du forfait, telles qu'une session les rapporte en passant.
/// Bande retouchée à la main à partir de `claude_simple` : une limite atteinte
/// ne se provoque pas sur commande.
#[test]
fn claude_limits() {
    let Some(t) = tape("claude_limits") else { return };
    let run = testkit::simple(provider("claude", &t, 0).as_ref(), &cwd());
    let limits: Vec<agents::Limit> = run
        .seen
        .iter()
        .filter_map(|s| match s {
            Seen::Event(Event::Limits { limits }) => Some(limits.clone()),
            _ => None,
        })
        .flatten()
        .collect();
    assert!(limits.iter().any(|l| l.status.as_deref() == Some("rejected")), "{limits:?}");
    assert!(run.turns[0].is_err(), "un tour refusé pour limite atteinte est un échec");
}

/// Aucune bande ne garde rien de personnel : connecteurs, instructions,
/// chemins, nom d'utilisateur, nom de la machine, adresses.
#[test]
fn les_bandes_ne_disent_rien_de_personnel() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("tapes");
    let me = agents::scrub::Personal::of_this_machine();
    let mut dirty = vec![];
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let raw = std::fs::read_to_string(entry.path()).unwrap_or_default();
        let left = agents::scrub::leaks(&raw, &me);
        if !left.is_empty() {
            dirty.push(format!("{} : {left:?}", entry.file_name().to_string_lossy()));
        }
    }
    assert!(dirty.is_empty(), "{dirty:#?}");
}

// L'agent meurt en plein tour : le tour finit tout de suite en échec, au
// lieu d'attendre une demi-heure de silence. Bandes retouchées à la main à
// partir de `*_simple` : le processus s'arrête juste après avoir pris le
// message (`{"dir":"exit"}`).
both!(crash_mid_turn, |which: &str| {
    let Some(t) = tape(&format!("{which}_crash_mid_turn")) else { return };
    let started = std::time::Instant::now();
    let run = testkit::simple(provider(which, &t, 0).as_ref(), &cwd());
    let err = run.turns[0].as_ref().expect_err("un tour dont l'agent meurt est un échec");
    assert!(err.to_string().contains("arrêté"), "{err}");
    assert!(started.elapsed() < std::time::Duration::from_secs(30), "la fin n'a pas attendu");
    assert!(run.seen.iter().any(|s| matches!(s, Seen::Closed)), "l'hôte apprend la mort");
});

/// « Laisser faire » chez Codex : Codex demande quand même, et l'atelier
/// refuse le `git push` au shell (règle du projet) — Codex ne l'exécute pas.
#[test]
fn codex_trusted_rules() {
    let Some(t) = tape("codex_trusted_rules") else { return };
    let run = testkit::trusted_rules(provider("codex", &t, 0).as_ref(), &cwd());
    ok(&run.turns[0]);
    let asked: Vec<&agents::Permission> = run
        .seen
        .iter()
        .filter_map(|s| match s {
            Seen::Permission(p) => Some(p),
            _ => None,
        })
        .collect();
    assert!(
        asked.iter().any(|p| p.command.as_deref().is_some_and(|c| c.contains("git push"))),
        "le git push est passé par l'atelier : {asked:?}"
    );
    assert!(
        !tools(&run)
            .iter()
            .any(|t| t.brief.as_deref().is_some_and(|b| b.contains("git push")) && t.status == Some(ToolStatus::Completed)),
        "le git push refusé ne s'est pas exécuté"
    );
}

/// Le faux agent, chaque lancement jouant le segment suivant de la bande.
fn sequenced(which: &str, tape: &Path) -> Box<dyn Provider> {
    let counter = std::env::temp_dir().join(format!(
        "bv-replay-{}-{}.seq",
        tape.file_stem().unwrap().to_string_lossy(),
        std::process::id()
    ));
    let _ = std::fs::remove_file(&counter);
    let launcher = Launcher {
        program: env!("CARGO_BIN_EXE_replay-agent").into(),
        args: vec![tape.to_string_lossy().to_string(), format!("seq:{}", counter.display())],
        env: vec![],
    };
    match which {
        "codex" => Box::new(Codex { launcher, procs: Arc::new(Plain) }),
        _ => Box::new(ClaudeSdk {
            launcher,
            claude: "claude".into(),
            procs: Arc::new(Plain),
            files: Arc::new(Recorded),
            plan_usage: false,
        }),
    }
}

// Bifurquer depuis une conversation introuvable : une session neuve, et la
// session le dit (`lost: fork`) au lieu de laisser croire qu'elle se souvient.
both!(resume_missing, |which: &str| {
    let Some(t) = tape(&format!("{which}_resume_missing")) else { return };
    let run = testkit::resume_missing(sequenced(which, &t).as_ref(), &cwd());
    ok(&run.turns[0]);
    assert_eq!(run.lost, Some("fork"));
});

// Un serveur MCP demande une confirmation pendant un appel d'outil : la
// demande arrive à l'hôte, sa réponse (oui) revient au serveur.
both!(elicitation, |which: &str| {
    let Some(t) = tape(&format!("{which}_elicitation")) else { return };
    let run = testkit::elicitation(provider(which, &t, 0).as_ref(), &cwd(), "mcp-elicit.mjs");
    ok(&run.turns[0]);
    assert!(run.seen.iter().any(|s| matches!(s, Seen::Elicitation(_))), "la demande est arrivée à l'hôte");
    assert!(run.text.to_lowercase().contains("confirm"), "le serveur a reçu le oui : {}", run.text);
});

/// « Laisser faire » chez Codex, et un message glissé pendant une commande.
#[test]
fn codex_steer_trusted() {
    let Some(t) = tape("codex_steer_trusted") else { return };
    let run = testkit::steer_trusted(provider("codex", &t, 0).as_ref(), &cwd(), "");
    ok(&run.turns[0]);
    assert!(run.text.starts_with("[Injected]"), "{}", run.text);
    assert!(run.text.to_lowercase().contains("banane"), "l'agent a lu le message glissé : {}", run.text);
}
