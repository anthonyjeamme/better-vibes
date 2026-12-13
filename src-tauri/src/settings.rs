//! Project settings.
//!
//! `.better-vibes/settings.json`, in the repo (§6): readable, versioned,
//! editable by hand. These are **not** secrets — those go into the system
//! vault and never come back out.
//!
//! Deliberately a bag of keys rather than a typed structure: adding one
//! setting must not cost a format migration.

use crate::held::held;
use std::collections::BTreeMap;

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "settings.json";

type Map = BTreeMap<String, String>;

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    let root = held(&store)
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    Ok(root.join(DIR).join(FILE))
}

pub fn read(store: &SharedStore, project_id: &str) -> Map {
    path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Map>(&raw).ok())
        .unwrap_or_default()
}

pub fn get(store: &SharedStore, project_id: &str, key: &str) -> String {
    read(store, project_id).get(key).cloned().unwrap_or_default()
}

/// Écrit une clé, sans rien annoncer : pour les réglages que Rust pose
/// lui-même (l'import de « laisser faire », par exemple). Une valeur vide
/// retire la clé.
pub fn put(store: &SharedStore, project_id: &str, key: &str, value: &str) -> Result<(), String> {
    let mut map = read(store, project_id);
    if value.is_empty() {
        map.remove(key);
    } else {
        map.insert(key.to_string(), value.to_string());
    }
    let p = path(store, project_id)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))
}

#[tauri::command(async)]
pub fn settings_read(store: tauri::State<'_, SharedStore>, project_id: String) -> Map {
    read(&store, &project_id)
}

#[tauri::command(async)]
pub fn settings_write(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    let mut map = read(&store, &project_id);
    let value = value.trim().to_string();

    // **Ce réglage-là ne se contente pas d'être écrit.**
    //
    // `tasks` décide de la liste d'outils qu'on annonce à l'agent — et cette
    // liste lui est donnée une fois, à l'ouverture de sa session. Écrire le
    // fichier ne la lui reprend pas : il continue sa vie avec l'ancienne, et
    // le cran qu'on vient de pousser ne veut rien dire avant le prochain
    // lancement de l'application. Sans rien pour le dire, ça se lit comme
    // « la case ne marche pas ».
    //
    // On ne coupe pas d'ici : une conversation en plein tour perdrait son
    // travail. On annonce, et l'interface reconstruit ses agents au moment où
    // ils ne font rien.
    // `slack` aussi : il donne l'outil `slack_reply` (`mcp.rs`).
    let retool = (key == "tasks" || key == "slack") && map.get(&key).map(String::as_str).unwrap_or("") != value;

    if value.is_empty() {
        map.remove(&key);
    } else {
        map.insert(key, value);
    }

    let p = path(&store, &project_id)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))?;

    // Après l'écriture seulement : un réglage qu'on n'a pas su poser n'a rien
    // changé, et il n'y a rien à rejouer.
    if retool {
        use tauri::Emitter;
        let _ = app.emit("settings://tools", &project_id);
    }
    Ok(())
}
