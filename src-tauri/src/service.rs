//! Le service : ce poste travaille même quand aucune fenêtre n'est ouverte.
//!
//! **Ce qui manquait.** Tout ce qui relie le poste à l'extérieur — publier ses
//! projets, écouter les demandes du téléphone et de l'assistant vocal, rendre
//! les réponses — vivait dans une fenêtre : la première ouverte le portait,
//! sous verrou, et la dernière fermée l'emportait avec le processus. Un mini PC
//! qui sert une organisation devait donc garder une fenêtre ouverte sur un
//! écran que personne ne regarde, et la retrouver ouverte après chaque
//! redémarrage.
//!
//! **Ce que c'est.** Une fenêtre de plus, jamais montrée (`service`), qui porte
//! ce travail-là et rien d'autre : pas d'écran, pas de projet. Les autres
//! fenêtres — celles qu'on voit — deviennent ses clientes : elles s'ouvrent,
//! se ferment, et le service ne s'en aperçoit pas. Sur le même PC elles lui
//! parlent sans passer par internet, par le processus qu'elles partagent.
//!
//! **Ce que ce n'est pas encore.** Un programme séparé de l'application. Le
//! moteur (agents, git, commandes) et le service sont le même processus que les
//! fenêtres ; fermer l'application depuis la zone de notification arrête tout.
//! L'état d'une conversation reste tenu par la fenêtre qui la suit — le
//! service en tient une copie pour celles que personne n'a ouvertes.
//!
//! **Rester en arrière-plan est un choix** (`serviceBackground`), coupé par
//! défaut : sans lui, fermer la dernière fenêtre quitte l'application, comme
//! toujours. Avec lui, une icône dans la zone de notification dit que le poste
//! travaille, et l'application démarre avec la session, sans fenêtre.

use std::sync::Mutex;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::held::held;

pub const LABEL: &str = "service";
/// `on` : le poste reste actif sans fenêtre, et démarre avec la session.
pub const BACKGROUND: &str = "serviceBackground";
const TRAY: &str = "service";

/// Ce que la ligne de commande a demandé à ce lancement.
#[derive(Default)]
pub struct Boot {
    /// `--background` : ne pas ouvrir de fenêtre. C'est ce que le démarrage
    /// avec la session passe.
    pub background: bool,
    /// `--pair CODE` : appairer ce poste à une organisation, sans écran. Pris
    /// une fois par la fenêtre de service (`service_boot`).
    pub pair: Mutex<Option<String>>,
}

impl Boot {
    pub fn from_args() -> Self {
        Self::parse(std::env::args().skip(1))
    }

    fn parse(args: impl Iterator<Item = String>) -> Self {
        let mut boot = Boot::default();
        let mut pair = None;
        let mut args = args.peekable();
        while let Some(a) = args.next() {
            if a == "--background" {
                boot.background = true;
            } else if a == "--pair" {
                pair = args.next();
            } else if let Some(code) = a.strip_prefix("--pair=") {
                pair = Some(code.to_string());
            }
        }
        boot.pair = Mutex::new(pair.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()));
        boot
    }
}

pub fn background(app: &AppHandle) -> bool {
    crate::prefs::get(app, BACKGROUND) == "on"
}

/// La fenêtre de service. Créée une fois, au lancement, avant les autres :
/// c'est elle qui doit prendre les verrous du pont.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(LABEL).is_some() {
        return Ok(());
    }
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("better-vibes — service")
        .inner_size(320.0, 200.0)
        .visible(false)
        .skip_taskbar(true)
        .decorations(false)
        .focused(false)
        .build()?;
    Ok(())
}

/// L'icône de la zone de notification : la seule trace visible d'un poste qui
/// travaille sans fenêtre, et le seul moyen de l'arrêter.
fn show_tray(app: &AppHandle) -> tauri::Result<()> {
    if app.tray_by_id(TRAY).is_some() {
        return Ok(());
    }
    let open = MenuItem::with_id(app, "open", "Ouvrir Better Vibes", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quitter (arrête les agents)", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip("Better Vibes — ce poste reste joignable")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => raise(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                raise(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Une fenêtre qu'on voit : celle qui existe déjà, sinon un accueil.
fn raise(app: &AppHandle) {
    let app = app.clone();
    // Sur son propre fil, comme le second lancement (`lib.rs`) : construire
    // une webview depuis le fil qui appelle donne des fenêtres figées.
    std::thread::spawn(move || {
        if let Some(w) = app
            .webview_windows()
            .into_iter()
            .find(|(label, _)| label != LABEL)
            .map(|(_, w)| w)
        {
            let _ = w.unminimize();
            let _ = w.set_focus();
            return;
        }
        if let Err(e) = crate::windows::another_launcher(&app) {
            log::error!("[service] fenêtre refusée : {e}");
        }
    });
}

/// Au lancement : l'icône, si le poste doit rester en arrière-plan.
pub fn start(app: &AppHandle) {
    if background(app) {
        if let Err(e) = show_tray(app) {
            log::error!("[service] icône de notification : {e}");
        }
    }
}

/// Une fenêtre vient de se fermer. S'il ne reste que le service et qu'on ne
/// lui a pas demandé de rester, l'application s'arrête — comme elle l'a
/// toujours fait à la dernière fenêtre.
pub fn window_closed(app: &AppHandle, closed: &str) {
    if closed == LABEL || background(app) {
        return;
    }
    let others = app
        .webview_windows()
        .keys()
        .filter(|l| l.as_str() != LABEL && l.as_str() != closed)
        .count();
    if others == 0 {
        app.exit(0);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInfo {
    pair: Option<String>,
}

/// Ce que la fenêtre de service doit faire en naissant. Le code d'appairage
/// n'est rendu qu'une fois.
#[tauri::command]
pub fn service_boot(boot: tauri::State<'_, Boot>) -> BootInfo {
    BootInfo {
        pair: held(&boot.pair).take(),
    }
}

#[tauri::command]
pub fn service_background(app: AppHandle) -> bool {
    background(&app)
}

/// Rester actif sans fenêtre, ou non. Trois choses bougent ensemble, parce
/// qu'aucune n'a de sens sans les autres : le réglage, l'icône, et le
/// démarrage avec la session.
#[tauri::command(async)]
pub fn service_set_background(app: AppHandle, on: bool) -> Result<(), String> {
    crate::prefs::prefs_write(
        app.clone(),
        BACKGROUND.to_string(),
        if on { "on".to_string() } else { String::new() },
    )?;
    if on {
        show_tray(&app).map_err(|e| e.to_string())?;
    } else {
        let _ = app.remove_tray_by_id(TRAY);
    }
    // En développement, on n'inscrit pas l'exécutable de `target/debug` au
    // démarrage de la session : il n'existera plus demain.
    #[cfg(not(debug_assertions))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let auto = app.autolaunch();
        let done = if on { auto.enable() } else { auto.disable() };
        // Déjà dans l'état voulu : `disable` échoue quand rien n'est inscrit.
        if let Err(e) = done {
            if on {
                return Err(format!("démarrage avec la session : {e}"));
            }
        }
    }
    Ok(())
}

/// Plus aucune fenêtre visible : personne ne travaille sur ce poste en ce
/// moment. Le service s'en sert avant de se mettre à jour seul.
#[tauri::command]
pub fn service_alone(app: AppHandle) -> bool {
    app.webview_windows().keys().all(|l| l == LABEL)
}

/// Une fenêtre montre-t-elle ce projet ? Le service ne suit une conversation
/// que si personne d'autre ne le fait : la fenêtre du projet tient le fil, et
/// deux copies qui écrivent le même fichier finissent par diverger.
#[tauri::command]
pub fn project_held(
    app: AppHandle,
    map: tauri::State<'_, crate::windows::WindowMap>,
    project_id: String,
) -> bool {
    crate::windows::shown(&app, &map, &project_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn boot(args: &[&str]) -> Boot {
        Boot::parse(args.iter().map(|s| s.to_string()))
    }

    #[test]
    fn rien_demande() {
        let b = boot(&[]);
        assert!(!b.background);
        assert!(held(&b.pair).is_none());
    }

    #[test]
    fn arriere_plan_et_code() {
        let b = boot(&["--background", "--pair", "A1B2C-3D4E5"]);
        assert!(b.background);
        assert_eq!(held(&b.pair).as_deref(), Some("A1B2C-3D4E5"));
    }

    #[test]
    fn code_colle() {
        let b = boot(&["--pair=A1B2C-3D4E5"]);
        assert_eq!(held(&b.pair).as_deref(), Some("A1B2C-3D4E5"));
    }

    #[test]
    fn code_vide_ignore() {
        assert!(held(&boot(&["--pair", "  "]).pair).is_none());
        assert!(held(&boot(&["--pair"]).pair).is_none());
    }
}
