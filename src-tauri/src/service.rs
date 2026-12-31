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
//! **Ce que c'est.** Un programme à part (`link.rs`) : le moteur — agents,
//! git, commandes, serveur MCP — et une fenêtre jamais montrée (`service`) qui
//! porte le pont vers l'extérieur et, quand il le faut, l'atelier des projets
//! que personne n'a ouverts (`ensure_workspace`). Les fenêtres qu'on voit
//! vivent dans un autre programme, le client : elles s'ouvrent, se ferment,
//! plantent même, et le service ne s'en aperçoit pas.
//!
//! **Rester en arrière-plan est un choix** (`serviceBackground`), coupé par
//! défaut : sans lui, le service s'arrête quand son dernier client s'en va —
//! fermer la dernière fenêtre quitte tout, comme toujours. Avec lui, une icône
//! dans la zone de notification dit que le poste travaille, et le service
//! démarre avec la session, sans fenêtre.
//!
//! **En un seul processus** (développement, ou réglage de secours), ce module
//! fait la même chose depuis le processus des fenêtres : c'est ce qu'il était
//! avant la séparation.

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
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()));
    // **Sa propre mémoire de navigateur.** Le service et le client sont deux
    // programmes (`link.rs`) ; partager le même dossier les lierait à la même
    // version du moteur de rendu, et une mise à jour de celui-ci pendant que
    // le service tourne empêcherait le client d'ouvrir la moindre fenêtre. La
    // session du compte, qui vivait dans ce dossier partagé, circule désormais
    // par le lien (`src/store/remote.ts`).
    if let Ok(dir) = app.path().app_local_data_dir() {
        builder = builder.data_directory(dir.join("service-webview"));
    }
    builder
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
            "quit" => {
                crate::keepalive::disarm(app);
                crate::link::goodbye();
                app.exit(0)
            }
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
    // Le service n'a pas de fenêtre à montrer : il lance le client, qui
    // retrouve la sienne s'il tourne déjà (instance unique).
    if crate::link::role() == crate::link::Role::Service {
        if let Ok(exe) = std::env::current_exe() {
            if let Err(e) = std::process::Command::new(exe).spawn() {
                log::error!("[service] client impossible à lancer : {e}");
            }
        }
        return;
    }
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
        crate::keepalive::arm(app);
        crate::keepalive::lock_after_boot();
    }
}

/// Une fenêtre vient de se fermer. S'il ne reste que le service et qu'on ne
/// lui a pas demandé de rester, l'application s'arrête — comme elle l'a
/// toujours fait à la dernière fenêtre.
pub fn window_closed(app: &AppHandle, closed: &str) {
    // La page d'un agent : personne ne l'a vue, sa fermeture ne dit rien.
    if closed.starts_with(crate::browser::LABEL) {
        return;
    }
    if let Some(map) = app.try_state::<crate::windows::WindowMap>() {
        map.clear(closed);
    }
    // Le client n'a que des fenêtres : la dernière fermée, il s'en va. C'est
    // le service qui décide de rester ou non (`link::serve`).
    let stays = crate::link::role() != crate::link::Role::Client && background(app);
    if closed == LABEL || stays {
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
    /// La version d'essai (`tauri.trial.conf.json`) : elle tourne à côté de
    /// l'application de tous les jours, et ne doit ni parler au téléphone ni
    /// répondre à sa place. Le pont reste éteint.
    trial: bool,
}

/// L'identifiant de la version d'essai : réglages, sessions et données de la
/// fenêtre à elle, rangés à part de ceux de l'application installée.
pub const TRIAL_IDENTIFIER: &str = "dev.bettervibes.trial";

pub fn is_trial(app: &AppHandle) -> bool {
    app.config().identifier == TRIAL_IDENTIFIER
}

/// Ce que la fenêtre de service doit faire en naissant. Le code d'appairage
/// n'est rendu qu'une fois.
#[tauri::command]
pub fn service_boot(app: AppHandle, boot: tauri::State<'_, Boot>) -> BootInfo {
    BootInfo {
        pair: held(&boot.pair).take(),
        trial: is_trial(&app),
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
    if on {
        crate::keepalive::arm(&app);
    } else {
        crate::keepalive::disarm(&app);
    }
    Ok(())
}

/// Plus aucune fenêtre visible : personne ne travaille sur ce poste en ce
/// moment. Le service s'en sert avant de se mettre à jour seul.
#[tauri::command]
pub fn service_alone(app: AppHandle) -> bool {
    app.webview_windows().keys().all(|l| l == LABEL) && crate::link::clients() == 0
}

/// **Un atelier que personne ne voit.**
///
/// Lancer une tâche, démarrer un fork, faire avancer un enchaînement : ce
/// travail-là est mené par l'atelier d'un projet — la fenêtre qui le montre.
/// Sans fenêtre, il ne se passait rien, et en silence : la tâche restait « en
/// attente », le fork « en cours » pour toujours.
///
/// Quand aucune fenêtre ne montre le projet, le service monte donc son atelier
/// dans sa fenêtre cachée (`src/windows/ServiceRoot.tsx`), le même que celui
/// qu'on voit, et c'est lui qui prend le travail. Dès qu'une vraie fenêtre
/// ouvre le projet, il le lui rend.
///
/// Ici : les projets dont l'atelier caché est monté et prêt.
static MOUNTED: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

fn mounted() -> &'static Mutex<std::collections::HashSet<String>> {
    MOUNTED.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// La fenêtre de service dit quels ateliers cachés sont prêts.
#[tauri::command]
pub fn service_mounted(project_id: String, on: bool) {
    let mut set = held(mounted());
    if on {
        set.insert(project_id);
    } else {
        set.remove(&project_id);
    }
}

/// Fait en sorte qu'un atelier — visible ou caché — tienne ce projet, et
/// attend qu'il soit prêt. `false` : personne ne l'a pris à temps ; l'appelant
/// continue quand même, et dira ce qu'il a toujours dit dans ce cas.
pub fn ensure_workspace(app: &AppHandle, project_id: &str) -> bool {
    let shown = |app: &AppHandle| {
        app.try_state::<crate::windows::WindowMap>()
            .is_some_and(|map| crate::windows::shown(app, &map, project_id))
    };
    if shown(app) || held(mounted()).contains(project_id) {
        return true;
    }
    use tauri::Emitter;
    let _ = app.emit("service://mount", serde_json::json!({ "projectId": project_id }));
    for _ in 0..100 {
        std::thread::sleep(std::time::Duration::from_millis(200));
        if shown(app) || held(mounted()).contains(project_id) {
            return true;
        }
    }
    log::warn!("[service] atelier caché de {project_id} : pas prêt en vingt secondes");
    false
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
