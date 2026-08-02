//! Les réglages **de la personne**, pas du projet.
//!
//! `settings.rs` écrit dans `.better-vibes/settings.json`, donc dans le dépôt :
//! c'est juste pour ce qui appartient au projet — sa langue, son arbitre. Mais
//! deux personnes ouvrent le même dépôt, et tout ce qui décrit *comment j'aime
//! travailler* n'a rien à y faire : versionné, mon réglage arrive dans le
//! `git status` de l'autre et l'écrase à chaque aller-retour.
//!
//! Le bug existait déjà en miniature avec `voiceLanguage` — la langue que *je*
//! parle, rangée dans le fichier commun.
//!
//! Donc ici : le dossier de configuration de l'application, une machine, une
//! personne. Même forme que les réglages de projet — un sac de clés plutôt
//! qu'une structure typée — pour qu'un réglage de plus ne coûte pas une
//! migration.

use std::collections::BTreeMap;
use std::path::PathBuf;

use tauri::Manager;

const FILE: &str = "prefs.json";

type Map = BTreeMap<String, String>;

fn path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join(FILE))
}

fn read(app: &tauri::AppHandle) -> Map {
    path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Map>(&raw).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn prefs_read(app: tauri::AppHandle) -> Map {
    read(&app)
}

/// Écrit une clé. Une valeur vide **efface** plutôt que de laisser une chaîne
/// nulle : le fichier reste lisible à la main, et « absent » veut dire la même
/// chose partout.
#[tauri::command]
pub fn prefs_write(app: tauri::AppHandle, key: String, value: String) -> Result<Map, String> {
    let mut map = read(&app);
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("clé vide".into());
    }
    let value = value.trim().to_string();
    if value.is_empty() {
        map.remove(&key);
    } else {
        map.insert(key, value);
    }

    let p = path(&app).ok_or("dossier de configuration introuvable")?;
    let body = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    std::fs::write(&p, body).map_err(|e| format!("cannot write: {e}"))?;
    Ok(map)
}
