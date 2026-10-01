//! Reading a project's domains.
//!
//! `domains.json` declares the **footprint** — the paths, for the scheduler —
//! and a one-line `note`, which is what the situation says about each zone.
//!
//! We read, we never write: domains are decided by hand.
//!
//! ## The per-domain memory is gone, and it was never used
//!
//! A domain used to be able to point at a memory file: prose about the zone,
//! with a character budget and a gauge in the technical panel. Measured before
//! removing it: **not one domain, in any project, ever had one.** Six months of
//! a field nobody filled.
//!
//! It isn't a coincidence, and that's why it isn't coming back. A memory about
//! a zone of the code describes the code — so it is exactly what an agent finds
//! faster by reading the code, and exactly what falls out of date without
//! anything being able to say so. What survives here is what the code *cannot*
//! state about itself: which paths make up the zone, and one line naming it.

use crate::held::held;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

#[derive(Debug, Deserialize)]
struct DomainDecl {
    id: String,
    name: String,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    note: String,
}

#[derive(Debug, Deserialize)]
struct DomainsFile {
    #[serde(default)]
    domains: Vec<DomainDecl>,
    #[serde(default)]
    ignore: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Domain {
    pub id: String,
    pub name: String,
    pub paths: Vec<String>,
    pub note: String,
}

fn dir(store: &SharedStore, project_id: &str) -> Option<PathBuf> {
    Some(
        held(&store)
            .get(project_id)?
            .path
            .join(".better-vibes"),
    )
}

/// The declared identifiers, and nothing else.
///
/// Serves to **close the vocabulary**: what isn't in there isn't a domain.
/// Returns an empty list when the project declares none — that isn't a missing
/// configuration, it's the default state.
pub fn ids(store: &SharedStore, project_id: &str) -> Vec<String> {
    let Some(dir) = dir(store, project_id) else {
        return Vec::new();
    };
    std::fs::read_to_string(dir.join("domains.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<DomainsFile>(&raw).ok())
        .map(|f| f.domains.into_iter().map(|d| d.id).collect())
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn domains_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Domain>, String> {
    let Some(dir) = dir(&store, &project_id) else {
        return Err(format!("unknown project: {project_id}"));
    };

    let raw = match std::fs::read_to_string(dir.join("domains.json")) {
        Ok(s) => s,
        // No declared domains: that isn't an error, it's a project that doesn't
        // need any yet. A domain is earned.
        Err(_) => return Ok(Vec::new()),
    };

    let file: DomainsFile =
        serde_json::from_str(&raw).map_err(|e| format!("domains.json illisible : {e}"))?;
    let _ = file.ignore;

    Ok(file
        .domains
        .into_iter()
        .map(|d| Domain {
            id: d.id,
            name: d.name,
            paths: d.paths,
            note: d.note,
        })
        .collect())
}
