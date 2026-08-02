//! Reading a project's domains.
//!
//! `domains.json` declares the **footprint** (paths, for the scheduler) and
//! points at the **memory** (prose, for the agent). Two consumers, two
//! formats, one declaration file.
//!
//! We read, we never write: domains are decided by hand.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

#[derive(Debug, Deserialize)]
struct DomainDecl {
    id: String,
    name: String,
    #[serde(default)]
    memory: String,
    #[serde(default)]
    budget: usize,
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
    pub budget: usize,
    /// The memory's content. Empty if the file doesn't exist.
    pub memory: String,
    /// The real size — derived, never written into the file: what is written in
    /// a memory gets injected, and a memory has no business describing itself.
    pub size: usize,
}

fn dir(store: &SharedStore, project_id: &str) -> Option<PathBuf> {
    Some(
        store
            .lock()
            .unwrap()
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

#[tauri::command]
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
        .map(|d| {
            let memory = if d.memory.is_empty() {
                String::new()
            } else {
                std::fs::read_to_string(dir.join(&d.memory)).unwrap_or_default()
            };
            Domain {
                size: memory.chars().count(),
                memory,
                id: d.id,
                name: d.name,
                paths: d.paths,
                note: d.note,
                budget: if d.budget == 0 { 2000 } else { d.budget },
            }
        })
        .collect())
}
