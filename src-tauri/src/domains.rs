//! Lecture des domaines d'un projet.
//!
//! `domains.json` déclare l'**empreinte** (des chemins, pour l'ordonnanceur) et
//! pointe vers la **mémoire** (de la prose, pour l'agent). Deux consommateurs,
//! deux formats, un seul fichier de déclaration.
//!
//! On lit, on n'écrit jamais : les domaines se décident à la main.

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
    /// Contenu de la mémoire. Vide si le fichier n'existe pas.
    pub memory: String,
    /// Taille réelle — dérivée, jamais écrite dans le fichier : ce qui est
    /// écrit dans une mémoire est injecté, et une mémoire n'a pas à se décrire
    /// elle-même.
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

/// Les identifiants déclarés, et rien d'autre.
///
/// Sert à **fermer le vocabulaire** : ce qui n'est pas là-dedans n'est pas un
/// domaine. Renvoie une liste vide quand le projet n'en déclare aucun — ce
/// n'est pas une configuration manquante, c'est l'état par défaut.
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
        // Pas de domaines déclarés : ce n'est pas une erreur, c'est un projet
        // qui n'en a pas encore besoin. Un domaine se gagne.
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
