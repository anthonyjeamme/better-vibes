//! Réglages du projet.
//!
//! `.better-vibes/settings.json`, dans le repo (§6) : lisible, versionné,
//! modifiable à la main. Ce ne sont **pas** des secrets — ceux-là vont dans le
//! coffre du système et ne ressortent jamais.
//!
//! Volontairement un sac de clés plutôt qu'une structure typée : chaque réglage
//! ajouté ne doit pas coûter une migration de format.

use std::collections::BTreeMap;

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "settings.json";

type Map = BTreeMap<String, String>;

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    let root = store
        .lock()
        .unwrap()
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

#[tauri::command]
pub fn settings_read(store: tauri::State<'_, SharedStore>, project_id: String) -> Map {
    read(&store, &project_id)
}

#[tauri::command]
pub fn settings_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    let mut map = read(&store, &project_id);
    let value = value.trim().to_string();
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
    std::fs::write(&p, body).map_err(|e| format!("cannot write: {e}"))
}
