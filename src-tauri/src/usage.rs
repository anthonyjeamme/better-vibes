//! What the tool spent.
//!
//! **We measure the machine, never the person** (charter §4): tokens and
//! dollars, properties of the tool and not anyone's performance. The counting
//! lives in the brique (`agents::history::usage`), which reads both providers'
//! session files and the throwaway-agent ledger (`.better-vibes/usage.jsonl`).
//! Here: the command, and the harvest that throwaway agents call before
//! erasing their session.
//!
//! **That ledger is git-ignored**, unlike the rest of `.better-vibes/`: the
//! other origins are read from the providers' storage, which doesn't travel
//! with the repository; versioned, the ledger alone would, and after a clone
//! the note would show a partial total that reads as a total.

use std::path::Path;

use agents::history::{usage, Homes};

use crate::held::held;
use crate::projects::SharedStore;

pub use usage::Usage;

/// **`async` is mandatory**: walking tens of megabytes on the main thread
/// would freeze the whole interface (§10).
#[tauri::command]
pub async fn usage_read(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Usage, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Usage::default());
    };
    let kinds = crate::agent::session_kinds(&app);
    tauri::async_runtime::spawn_blocking(move || usage::collect(&Homes::detect(), &root, &kinds))
        .await
        .map_err(|e| format!("reading usage was interrupted: {e}"))
}

/// Ce qu'un agent ponctuel a coûté, rangé au registre du projet.
///
/// La session jetable ne laisse rien sur le disque (`Start::ephemeral`) : il
/// n'y a plus de fichier à moissonner, le décompte du tour est la seule trace.
/// Le modèle porte un nom qui garde le tarif (`claude-haiku-…`) ; Codex n'a
/// pas de tarif, il est compté en jetons.
pub fn record_oneshot(cwd: &Path, label: &str, provider: &str, tier_model: &str, u: agents::TurnUsage) {
    let model = match (provider, tier_model) {
        ("codex", _) => "codex".to_string(),
        (_, m) if m.starts_with("claude-") => m.to_string(),
        (_, m) => format!("claude-{m}-oneshot"),
    };
    usage::append(
        cwd,
        &[usage::Entry {
            at: crate::tasks::now_stamp(),
            label: label.to_string(),
            model,
            messages: 1,
            input: u.input,
            write_5m: u.cache_write,
            write_1h: 0,
            read: u.cache_read,
            output: u.output,
        }],
    );
}
