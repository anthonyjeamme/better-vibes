//! The settings **of the person**, not of the project.
//!
//! `settings.rs` writes into `.better-vibes/settings.json`, so into the
//! repository: that's right for what belongs to the project — its language,
//! its arbiter. But two people open the same repository, and anything that
//! describes *how I like to work* has no business there: versioned, my setting
//! lands in the other's `git status` and overwrites it on every round trip.
//!
//! The bug already existed in miniature with `voiceLanguage` — the language
//! *I* speak, filed in the shared file.
//!
//! So here: the application's config folder, one machine, one person. Same
//! shape as project settings — a bag of keys rather than a typed structure —
//! so that one more setting doesn't cost a migration.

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

#[tauri::command(async)]
pub fn prefs_read(app: tauri::AppHandle) -> Map {
    read(&app)
}

/// One key, read from Rust. Empty when it isn't set.
///
/// The interface reads its preferences once at startup and keeps them; this
/// exists for the one thing that happens **before** any interface: a window is
/// created with a background colour, and nobody is there yet to say which.
pub fn get(app: &tauri::AppHandle, key: &str) -> String {
    read(app).get(key).cloned().unwrap_or_default()
}

/// Writes a key. An empty value **erases** rather than leaving a null string:
/// the file stays readable by hand, and “absent” means the same thing
/// everywhere.
#[tauri::command(async)]
pub fn prefs_write(app: tauri::AppHandle, key: String, value: String) -> Result<Map, String> {
    // **Lire, modifier, écrire doit être indivisible.**
    //
    // La fin de l'accueil écrit deux clés coup sur coup — le nom et le profil —
    // et deux fenêtres peuvent écrire en même temps. Chaque appel relisait le
    // fichier avant d'y ajouter la sienne : celui qui finissait second écrasait
    // le premier, et l'on perdait une préférence au moment précis où on venait
    // de la choisir.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let mut map = read(&app);
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("empty key".into());
    }
    let value = value.trim().to_string();
    if value.is_empty() {
        map.remove(&key);
    } else {
        map.insert(key, value);
    }

    let p = path(&app).ok_or("config folder not found")?;
    let body = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))?;
    Ok(map)
}

/// Le nom que la machine se donne, pour baptiser le poste par défaut.
///
/// Windows le tient dans `COMPUTERNAME`, les autres dans `HOSTNAME` — quand le
/// shell l'exporte. Vide sinon : l'interface a alors son propre repli.
#[tauri::command]
pub fn host_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default()
}
