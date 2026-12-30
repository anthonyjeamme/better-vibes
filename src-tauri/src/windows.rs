//! Windows.
//!
//! Model borrowed from VS Code:
//!   - opening a project **replaces the current window's content**;
//!   - “new window” is a separate, explicit action.
//!
//! A technical note paid for dearly: building a webview window **from a
//! synchronous command handler** blocks the main thread on Windows. The window
//! is born white and frozen, and even refuses to close. Hence `async` commands
//! for anything that creates a window.
//!
//! Consequence of in-place navigation: Rust no longer knows which window shows
//! what. Hence the `WindowMap` registry below — it's what lets us raise the
//! window already holding a project instead of opening it twice.
//! l'ouvrir deux fois.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// The window's background, before its webview exists.
///
/// Without it, WebView2 paints white before the first render and the window
/// flashes on every open. Which colour is right depends on the theme, and the
/// theme is a preference: it's read from disk here because at this point
/// there is no interface to ask — see `store/theme.ts`, which mirrors it there
/// for exactly this.
fn bg(app: &AppHandle) -> tauri::window::Color {
    if crate::prefs::get(app, "theme") == "light" {
        // `--surface-0` of the light theme (#f1f1f4).
        tauri::window::Color(241, 241, 244, 255)
    } else {
        // `--surface-0` of the dark theme (#0e0e0e).
        tauri::window::Color(14, 14, 14, 255)
    }
}

use crate::projects::{self, Project, SharedStore};
use crate::held::held;

pub const LAUNCHER: &str = "launcher";

/// window label -> id of the project shown.
#[derive(Default)]
pub struct WindowMap(pub Mutex<HashMap<String, String>>);

impl WindowMap {
    /// Looks for a window **other than** `except` already showing this project.
    /// Purges entries whose window no longer exists along the way.
    fn holder(&self, app: &AppHandle, project_id: &str, except: &str) -> Option<String> {
        let mut map = held(&self.0);
        map.retain(|label, _| app.get_webview_window(label).is_some());
        map.iter()
            .find(|(label, id)| id.as_str() == project_id && label.as_str() != except)
            .map(|(label, _)| label.clone())
    }

    fn set(&self, label: &str, project_id: &str) {
        held(&self.0)
            .insert(label.to_string(), project_id.to_string());
        // En deux processus, le service doit savoir ce que les fenêtres
        // montrent : c'est ce qui lui fait lâcher un projet qu'il suivait seul.
        crate::link::hold(label, Some(project_id));
    }

    pub fn clear(&self, label: &str) {
        held(&self.0).remove(label);
        crate::link::hold(label, None);
    }
}

/// La fenêtre où ce projet est ouvert, dans ce processus.
pub fn host(app: &AppHandle, project_id: &str) -> Option<tauri::Window> {
    let label = app.state::<WindowMap>().holder(app, project_id, "").unwrap_or_else(|| project_window_label(project_id));
    app.get_window(&label)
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
        .background_color(bg(app))
        .center()
        .build()?;

    Ok(())
}

// ------------------------------------------------------------------- commands

/// Raises a webview error into the Rust log.
/// Without it, an error loading the modules gives a mute white page.
#[tauri::command]
pub fn report_boot_error(label: String, message: String) {
    log::error!("[webview {label}] {message}");
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenOutcome {
    /// The project was already open elsewhere: we raised that window instead,
    /// and the caller must not navigate.
    pub focused_elsewhere: bool,
    pub project: Option<Project>,
}

/// Opens a project **in the current window** — unless it is already open in
/// another one, in which case we go there rather than duplicating it.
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
    let project = { held(&store).get(&id) };
    let Some(project) = project else {
        return Err(format!("projet inconnu : {id}"));
    };

    windows.set(&current_label, &id);

    Ok(OpenOutcome {
        focused_elsewhere: false,
        project: Some(project),
    })
}

/// The window returns to the home screen: it no longer holds a project.
#[tauri::command]
pub fn release_project(windows: tauri::State<'_, WindowMap>, current_label: String) {
    windows.clear(&current_label);
}

/// Opens a project in a **new** OS window — the explicit action.
/// If the project is already shown somewhere, we go there instead of
/// duplicating it.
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

    let project = { held(&store).get(&id) };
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
        .background_color(bg(&app))
        .center()
        .build()
        .map_err(|e| e.to_string())?;

    windows.set(&label, &id);
    Ok(())
}

pub fn project_window_label(id: &str) -> String {
    format!("project:{id}")
}

/// Une fenêtre montre-t-elle ce projet — dans sa propre fenêtre, ou à la place
/// d'un accueil ? Voir `service::project_held`.
pub fn shown(app: &AppHandle, map: &WindowMap, project_id: &str) -> bool {
    app.get_webview_window(&project_window_label(project_id)).is_some()
        || map.holder(app, project_id, "").is_some()
        || crate::link::held_by_client(project_id)
}

/// A new empty window, on the home screen.
#[tauri::command]
pub async fn new_window(app: AppHandle) -> Result<(), String> {
    another_launcher(&app).map_err(|e| e.to_string())
}

/// Une fenêtre d'accueil de plus, sous un nom que personne n'a déjà.
///
/// Sortie de `new_window` parce qu'un second lancement de l'application en
/// demande exactement une, et qu'il n'arrive pas par une commande : le verrou
/// d'instance unique l'appelle depuis son propre fil. Voir `lib.rs`.
pub fn another_launcher(app: &AppHandle) -> tauri::Result<()> {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    open_launcher_window(app, &format!("{LAUNCHER}-{n}"))
}
