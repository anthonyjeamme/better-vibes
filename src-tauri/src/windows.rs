//! Fenêtres.
//!
//! Modèle repris de VS Code :
//!   - ouvrir un projet **remplace le contenu de la fenêtre courante** ;
//!   - « nouvelle fenêtre » est une action séparée et explicite.
//!
//! Note technique payée cher : construire une fenêtre webview **depuis un
//! handler de commande synchrone** bloque le thread principal sur Windows. La
//! fenêtre naît blanche et gelée, et refuse même de se fermer. D'où les
//! commandes `async` pour tout ce qui crée une fenêtre.
//!
//! Conséquence de la navigation interne : Rust ne sait plus quelle fenêtre
//! affiche quoi. D'où le registre `WindowMap` ci-dessous — c'est lui qui permet
//! de ramener au premier plan la fenêtre qui tient déjà un projet au lieu de
//! l'ouvrir deux fois.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Fond de fenêtre = `--surface-0` du thème (#0e0e0e).
/// Sans ça, WebView2 peint du blanc avant le premier rendu : la fenêtre
/// clignote en blanc à chaque ouverture.
const BG: tauri::window::Color = tauri::window::Color(14, 14, 14, 255);

use crate::projects::{self, Project, SharedStore};

pub const LAUNCHER: &str = "launcher";

/// label de fenêtre -> id de projet affiché.
#[derive(Default)]
pub struct WindowMap(pub Mutex<HashMap<String, String>>);

impl WindowMap {
    /// Cherche une **autre** fenêtre que `except` qui affiche déjà ce projet.
    /// Purge au passage les entrées dont la fenêtre n'existe plus.
    fn holder(&self, app: &AppHandle, project_id: &str, except: &str) -> Option<String> {
        let mut map = self.0.lock().unwrap();
        map.retain(|label, _| app.get_webview_window(label).is_some());
        map.iter()
            .find(|(label, id)| id.as_str() == project_id && label.as_str() != except)
            .map(|(label, _)| label.clone())
    }

    fn set(&self, label: &str, project_id: &str) {
        self.0
            .lock()
            .unwrap()
            .insert(label.to_string(), project_id.to_string());
    }

    fn clear(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
    }
}

fn focus(app: &AppHandle, label: &str) -> bool {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        true
    } else {
        false
    }
}

pub fn open_launcher_window(app: &AppHandle, label: &str) -> tauri::Result<()> {
    if focus(app, label) {
        return Ok(());
    }

    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("better-vibes — projets")
        .inner_size(860.0, 660.0)
        .min_inner_size(520.0, 400.0)
        .decorations(false)
        .background_color(BG)
        .center()
        .build()?;

    Ok(())
}

// ------------------------------------------------------------------ commandes

/// Remontée d'une erreur de la webview vers le log Rust.
/// Sans ça, une erreur au chargement des modules donne une page blanche muette.
#[tauri::command]
pub fn report_boot_error(label: String, message: String) {
    log::error!("[webview {label}] {message}");
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenOutcome {
    /// Le projet était déjà ouvert ailleurs : on a ramené cette fenêtre-là au
    /// premier plan, l'appelant ne doit pas naviguer.
    pub focused_elsewhere: bool,
    pub project: Option<Project>,
}

/// Ouvre un projet **dans la fenêtre courante** — sauf s'il est déjà ouvert
/// dans une autre fenêtre, auquel cas on y va plutôt que de le dupliquer.
#[tauri::command]
pub fn open_project(
    app: AppHandle,
    store: tauri::State<'_, SharedStore>,
    windows: tauri::State<'_, WindowMap>,
    id: String,
    current_label: String,
) -> Result<OpenOutcome, String> {
    if let Some(other) = windows.holder(&app, &id, &current_label) {
        if focus(&app, &other) {
            return Ok(OpenOutcome {
                focused_elsewhere: true,
                project: None,
            });
        }
    }

    projects::touch_opened(&store, &id);
    let project = { store.lock().unwrap().get(&id) };
    let Some(project) = project else {
        return Err(format!("projet inconnu : {id}"));
    };

    windows.set(&current_label, &id);

    Ok(OpenOutcome {
        focused_elsewhere: false,
        project: Some(project),
    })
}

/// La fenêtre revient sur l'accueil : elle ne tient plus de projet.
#[tauri::command]
pub fn release_project(windows: tauri::State<'_, WindowMap>, current_label: String) {
    windows.clear(&current_label);
}

/// Ouvre un projet dans une **nouvelle** fenêtre OS — l'action explicite.
/// Si le projet est déjà affiché quelque part, on y va au lieu de dupliquer.
#[tauri::command]
pub async fn open_project_in_new_window(
    app: AppHandle,
    store: tauri::State<'_, SharedStore>,
    windows: tauri::State<'_, WindowMap>,
    id: String,
    current_label: String,
) -> Result<(), String> {
    if let Some(other) = windows.holder(&app, &id, &current_label) {
        if focus(&app, &other) {
            return Ok(());
        }
    }

    let project = { store.lock().unwrap().get(&id) };
    let Some(project) = project else {
        return Err(format!("projet inconnu : {id}"));
    };
    projects::touch_opened(&store, &id);

    let label = project_window_label(&id);
    if focus(&app, &label) {
        return Ok(());
    }

    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into()))
        .title(format!("{} — better-vibes", project.name))
        .inner_size(1280.0, 820.0)
        .min_inner_size(900.0, 560.0)
        .decorations(false)
        .background_color(BG)
        .center()
        .build()
        .map_err(|e| e.to_string())?;

    windows.set(&label, &id);
    Ok(())
}

pub fn project_window_label(id: &str) -> String {
    format!("project:{id}")
}

/// Nouvelle fenêtre vide, sur l'accueil.
#[tauri::command]
pub async fn new_window(app: AppHandle) -> Result<(), String> {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let label = format!("{LAUNCHER}-{n}");
    open_launcher_window(&app, &label).map_err(|e| e.to_string())
}
