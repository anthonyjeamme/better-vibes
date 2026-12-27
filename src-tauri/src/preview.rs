//! The preview: a **project browser**, not an iframe.
//!
//! This isn't a browser for comfort: it's the validation harness (charter §7).
//! An iframe couldn't carry it — any page sending `X-Frame-Options` refuses to
//! load in one. And a preview that only shows pages consenting to be framed
//! isn't a preview.
//!
//! So the window carries **our webview across the whole frame**, and on top of
//! it, in the content area, **one webview per tab** — only one of them visible.
//!
//! Why tabs: because they all belong to the project. That's the difference
//! between a preview window and a workshop — you no longer mix the client's
//! staging with forty unrelated pages.
//!
//! Two accepted trade-offs:
//!   - a native webview doesn't follow the CSS flow. It's our interface that
//!     measures the hole and **states** its dimensions, on every resize;
//!   - an inactive tab stays **alive**. That's the whole point of a tab — you
//!     come back and the form is still filled in — and it is paid for in memory.
//!
//! The page can't talk to us over IPC: Tauri forbids that to remote origins,
//! and rightly so. The injected script goes through the local HTTP server,
//! which has a happy side effect — the same script will work in a browser
//! extension, where IPC won't exist either.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use serde_json::Value;
use crate::held::held;
use tauri::{
    webview::WebviewBuilder, window::WindowBuilder, AppHandle, Emitter, LogicalPosition,
    LogicalSize, Manager, WebviewUrl,
};

/// The preview window's background, before its webview exists. Same reason and
/// same source as in `windows.rs`: the theme is read from disk, since at this
/// point there is no interface to ask.
fn bg(app: &AppHandle) -> tauri::window::Color {
    if crate::prefs::get(app, "theme") == "light" {
        tauri::window::Color(241, 241, 244, 255)
    } else {
        tauri::window::Color(14, 14, 14, 255)
    }
}

/// Presumed height of our chrome at the first render. The interface corrects it
/// as soon as it has measured — this is only a starting point to avoid a jump.
const CHROME_H: f64 = 78.0;

const ANNOTATE: &str = include_str!("../scripts/annotate.js");

pub fn chrome_label(label: &str) -> String {
    format!("{label}-chrome")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tab {
    /// Its webview's label. Serves as identity — it is never reused.
    pub id: String,
    pub url: String,
    /// The page's `<title>`, reported by the injected script. Only the page knows
    /// it.
    pub title: String,
    /// The name given to **this tab**, which dies with it.
    ///
    /// Deliberately volatile, and deliberately distinct from a bookmark's name.
    /// Two tabs can hold the same page to try two things — an empty basket and
    /// a full one — and that's precisely where you need to tell them apart by
    /// eye. A name filed under the address would give both the same one, which
    /// is the opposite of the service rendered.
    ///
    /// It is written nowhere: what doesn't outlive the tab has no business in
    /// the project.
    pub name: String,
    /// A fresh tab: **it has no webview**.
    ///
    /// That's what lets our home screen show with nothing more: our chrome
    /// already fills the whole window, pages are laid on top. No page laid on
    /// it, and the hole we reserved for the page becomes a surface of ours. A
    /// home tab materialises at the first address given to it — it never stays a
    /// special case.
    pub home: bool,
}

#[derive(Default)]
struct Tabs {
    list: Vec<Tab>,
    active: usize,
    next: usize,
    /// A preview window belongs to one project and one only. Keeping it here
    /// avoids asking the interface again when materialising a home tab, when it
    /// hasn't changed since opening.
    project: String,
}

fn registry() -> &'static Mutex<HashMap<String, Tabs>> {
    static T: OnceLock<Mutex<HashMap<String, Tabs>>> = OnceLock::new();
    T.get_or_init(Default::default)
}

/// The margins between the window edge and the page, in logical points.
///
/// We keep the **margins**, not the rectangle: they don't depend on the window's
/// size. Resizing becomes a simple computation, without waiting for the
/// interface to measure and answer — otherwise the page drags one round trip
/// behind the cursor for the whole drag.
#[derive(Clone, Copy, Default)]
struct Insets {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

fn insets() -> &'static Mutex<HashMap<String, Insets>> {
    static I: OnceLock<Mutex<HashMap<String, Insets>>> = OnceLock::new();
    I.get_or_init(Default::default)
}

fn logical_size(window: &tauri::Window) -> (f64, f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    match window.inner_size() {
        Ok(s) => (s.width as f64 / scale, s.height as f64 / scale),
        Err(_) => (0.0, 0.0),
    }
}

fn set_rect(wv: &tauri::webview::Webview, x: f64, y: f64, w: f64, h: f64) {
    let _ = wv.set_bounds(tauri::Rect {
        position: LogicalPosition::new(x, y).into(),
        size: LogicalSize::new(w.max(1.0), h.max(1.0)).into(),
    });
}

/// A window's visible tab.
fn active_of(app: &AppHandle, label: &str) -> Result<tauri::webview::Webview, String> {
    let id = {
        let reg = held(&registry());
        let tabs = reg
            .get(label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        tabs.list
            .get(tabs.active)
            .map(|t| t.id.clone())
            .ok_or("aucun onglet")?
    };
    app.get_webview(&id).ok_or_else(|| "onglet disparu".into())
}

fn snapshot(label: &str) -> (Vec<Tab>, usize) {
    let reg = held(&registry());
    match reg.get(label) {
        Some(t) => (t.list.clone(), t.active),
        None => (Vec::new(), 0),
    }
}

/// The list has changed: the interface redraws it.
fn announce(app: &AppHandle, label: &str) {
    let (list, active) = snapshot(label);
    let _ = app.emit_to(
        chrome_label(label).as_str(),
        "preview://tabs",
        serde_json::json!({ "tabs": list, "active": active }),
    );
}

/// Realigns chrome and tabs on the window's current size.
///
/// **A child added by `add_child` keeps the dimensions it was given.** It
/// doesn't follow the window: without this realignment, maximising left our
/// chrome at its original size, so its DOM never received a `resize`, so
/// nothing moved any more.
fn relayout(app: &AppHandle, label: &str) {
    let Some(window) = app.get_window(label) else {
        return;
    };
    let (w, h) = logical_size(&window);
    if w <= 0.0 || h <= 0.0 {
        return;
    }

    if let Some(chrome) = app.get_webview(&chrome_label(label)) {
        set_rect(&chrome, 0.0, 0.0, w, h);
    }

    let i = held(&insets())
        .get(label)
        .copied()
        .unwrap_or(Insets {
            top: CHROME_H,
            ..Default::default()
        });

    let (list, active) = snapshot(label);
    for (n, tab) in list.iter().enumerate() {
        let Some(wv) = app.get_webview(&tab.id) else {
            continue;
        };
        if n == active {
            let _ = wv.show();
            set_rect(
                &wv,
                i.left,
                i.top,
                w - i.left - i.right,
                h - i.top - i.bottom,
            );
        } else {
            // Hidden, not destroyed: you come back and the page is intact.
            let _ = wv.hide();
        }
    }
}

/// The minimal encoding sufficient for a query parameter.
fn q(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Opens an **empty** tab — our home screen — and makes it active.
///
/// Nothing to build: a tab with no webview *is* the home screen. Everything
/// that follows (layout, selection, closing) treats it like the others.
fn open_home(app: &AppHandle, label: &str, project_id: &str) -> Result<String, String> {
    let id = {
        let mut reg = held(&registry());
        let tabs = reg.entry(label.to_string()).or_default();
        if tabs.project.is_empty() {
            tabs.project = project_id.to_string();
        }
        tabs.next += 1;
        let id = format!("{label}-tab{}", tabs.next);
        tabs.list.push(Tab {
            id: id.clone(),
            url: String::new(),
            title: String::new(),
            name: String::new(),
            home: true,
        });
        tabs.active = tabs.list.len() - 1;
        id
    };

    relayout(app, label);
    announce(app, label);
    Ok(id)
}

/// Lays a tab's webview down and wires it to the window.
///
/// Shared by direct opening and by materialising a home tab: both must produce
/// exactly the same tab, injected script included. Writing this twice is a
/// guarantee that one day one of the two will have lost the annotation.
/// l'annotation.
fn attach(app: &AppHandle, label: &str, id: &str, url: &str, project_id: &str) -> Result<(), String> {
    let window = app
        .get_window(label)
        .ok_or_else(|| format!("no window {label}"))?;

    // Le laissez-passer voyage dans le chemin : c'est ce qui distingue notre
    // script d'un site quelconque qui balaierait la boucle locale. Il n'est
    // glissé qu'ici, à l'injection, et n'apparaît nulle part dans la page.
    let endpoint = {
        let mcp = app.state::<crate::mcp::McpServer>();
        format!("http://127.0.0.1:{}/annotate/{}", mcp.port, mcp.gate)
    };
    let script = ANNOTATE
        .replace("__BV_ENDPOINT__", &endpoint)
        .replace("__BV_PROJECT__", project_id)
        .replace("__BV_TAB__", &id);

    let target = url
        .parse()
        .map_err(|e| format!("adresse illisible : {e}"))?;

    // The address bar follows the page, not the other way round: it's the page
    // that says where it went, including when a link took it there.
    let notify = app.clone();
    let win = label.to_string();
    let me = id.to_string();

    let (w, h) = logical_size(&window);
    let mut builder = WebviewBuilder::new(id, WebviewUrl::External(target))
                .initialization_script(&script)
                .on_navigation(move |u| {
                    // Sur le fil de l'interface, et prend le registre en
                    // bloquant : nommé, sinon le guetteur dirait « aucune
                    // commande en cours » pendant qu'il le tient.
                    let _frame = crate::watch::enter("preview:on_navigation");
                    let mut reg = held(&registry());
                    if let Some(tabs) = reg.get_mut(&win) {
                        if let Some(t) = tabs.list.iter_mut().find(|t| t.id == me) {
                            t.url = u.to_string();
                        }
                    }
                    drop(reg);
                    announce(&notify, &win);
                    true
                });

    // **One cookie jar per project.**
    //
    // Without it there is only one for the whole application, and two projects
    // served on the same port — `localhost:3000` is the norm, not the exception
    // — share their sessions. You log in as admin on one's staging, open the
    // other, and you're “already logged in”. Nothing breaks, nothing says so:
    // the worst kind of trap (charter §7).
    //
    // Tauri indexes its web contexts by this path: the tabs of one project
    // share it, those of another get a fresh one. The price is one browser
    // process tree per open project, which goes with the one-window-per-project
    // principle.
    //
    // These folders are only cleaned on request (`browser::browser_clear`) — they
    // also hold the cache, which isn't small.
    if let Some(dir) = profile(app, project_id) {
        builder = builder.data_directory(dir);
    }

    window
        .add_child(
            builder,
            LogicalPosition::new(0.0, CHROME_H),
            LogicalSize::new(w, (h - CHROME_H).max(1.0)),
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// A project id reduced to what makes a folder name or a window label. The same
/// on both sides, so a window can be tied to its cookie jar by looking at them.
fn slug(project_id: &str) -> String {
    project_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

/// Le dossier de navigateur d'un projet : ses cookies, ses sessions, son cache.
/// Les pages des agents (`browser.rs`) s'ouvrent dans le même.
pub fn profile(app: &AppHandle, project_id: &str) -> Option<std::path::PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join("browser").join(slug(project_id)))
}

/// Opens a tab in an existing window and makes it active.
fn spawn_tab(app: &AppHandle, label: &str, url: &str, project_id: &str) -> Result<String, String> {
    spawn_tab_at(app, label, url, project_id, None, true)
}

/// Un onglet, posé où il faut et actif ou non.
///
/// Deux paramètres que l'ouverture directe n'a jamais eu à se poser, et qu'un
/// lien impose : **d'où il vient** et **s'il prend la main**. Un onglet né d'un
/// lien se range à côté de celui qui l'a ouvert — c'est ce que fait un
/// navigateur, et le retrouver au bout d'une rangée de dix serait le perdre. Et
/// le clic molette met de côté sans partir : il n'active pas.
fn spawn_tab_at(
    app: &AppHandle,
    label: &str,
    url: &str,
    project_id: &str,
    after: Option<&str>,
    focus: bool,
) -> Result<String, String> {
    let id = {
        let mut reg = held(&registry());
        let tabs = reg.entry(label.to_string()).or_default();
        if tabs.project.is_empty() {
            tabs.project = project_id.to_string();
        }
        tabs.next += 1;
        format!("{label}-tab{}", tabs.next)
    };

    attach(app, label, &id, url, project_id)?;

    {
        let mut reg = held(&registry());
        let tabs = reg.entry(label.to_string()).or_default();
        let at = after
            .and_then(|src| tabs.list.iter().position(|t| t.id == src))
            .map_or(tabs.list.len(), |i| i + 1);

        tabs.list.insert(
            at,
            Tab {
                id: id.clone(),
                url: url.to_string(),
                title: String::new(),
                name: String::new(),
                home: false,
            },
        );

        if focus {
            tabs.active = at;
        } else if at <= tabs.active {
            // Insérer avant l'actif décale son indice : sans ça, ouvrir un
            // onglet en arrière-plan faisait sauter la rangée sur le voisin,
            // ce qui est exactement l'inverse de ce qu'on demandait.
            tabs.active += 1;
        }
        // Le décalage ci-dessus peut sortir des bornes sur une liste qui était
        // vide. Ça ne devrait pas arriver — il faut une page pour cliquer
        // dedans — mais un indice hors bornes rend une rangée sans onglet actif
        // et rien ne dirait pourquoi.
        tabs.active = tabs.active.min(tabs.list.len().saturating_sub(1));
    }

    relayout(app, label);
    announce(app, label);
    Ok(id)
}

/// Une page a demandé un onglet : clic molette, `target="_blank"`, `window.open`.
///
/// La demande vient du script injecté, par HTTP sur la boucle locale — une page
/// distante n'a pas le droit de parler en IPC à Tauri, et c'est le même chemin
/// que l'annotation. Elle nomme l'onglet d'où elle part, ce qui suffit à placer
/// le nouveau à côté.
///
/// **Sur le fil principal**, parce que créer une webview lui appartient. Appelé
/// depuis le fil du serveur HTTP, ça n'aurait pas tenu.
pub fn open_from_page(app: &AppHandle, v: &Value) {
    let get = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let (project, tab, url) = (get("project"), get("tab"), get("url"));

    // Une page peut demander n'importe quoi : on n'ouvre que ce qui se navigue.
    if project.is_empty() || !(url.starts_with("http://") || url.starts_with("https://")) {
        return;
    }
    let focus = v.get("focus").and_then(Value::as_bool).unwrap_or(true);
    let label = format!("preview-{}", slug(&project));

    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        // Créer une webview, sur le fil de l'interface, hors de toute commande :
        // exactement le trou que le guetteur ne savait pas nommer.
        let _frame = crate::watch::enter("preview:open_from_page");
        let after = (!tab.is_empty()).then_some(tab.as_str());
        if let Err(e) = spawn_tab_at(&app, &label, &url, &project, after, focus) {
            log::warn!("[preview] onglet refusé : {e}");
        }
    });
}

#[tauri::command]
pub async fn open_preview(
    app: AppHandle,
    url: String,
    title: String,
    project_id: String,
) -> Result<(), String> {
    show(&app, &url, &title, &project_id, false).map(|_| ())
}

/// **Le bouton « Ouvrir dans le navigateur pour tester ».**
///
/// L'aperçu du projet sur la bonne page, et connecté avec ce compte du coffre
/// si la session n'est pas ouverte. Les serveurs, eux, sont lancés avant par le
/// bouton (`src/components/TestButton.tsx`).
///
/// Une connexion ratée n'est pas un échec du bouton : la fenêtre est ouverte,
/// l'humain peut finir à la main. On rend quand même pourquoi.
#[tauri::command]
pub async fn browser_test(
    app: AppHandle,
    url: String,
    title: String,
    project_id: String,
    account: Option<String>,
) -> Result<Option<crate::browser::SignedIn>, String> {
    let target = url.parse().map_err(|e| format!("adresse illisible : {e}"))?;
    // Avant d'ouvrir : un compte inconnu se dit tout de suite.
    let entry = match account.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
        Some(name) => Some(crate::vault::find(&app, &project_id, name)?),
        None => None,
    };
    let id = show(&app, &url, &title, &project_id, true)?;
    let Some(entry) = entry else { return Ok(None) };
    if !crate::cdp::available() {
        return Err("page ouverte, mais la connexion automatique ne marche que sous Windows pour l'instant".into());
    }
    let wv = app.get_webview(&id).ok_or("onglet disparu")?;
    tauri::async_runtime::spawn_blocking(move || crate::browser::bring(wv, &project_id, &entry, &target))
        .await
        .map_err(|e| format!("connexion interrompue : {e}"))?
        .map(Some)
}

/// Montre une adresse dans l'aperçu du projet et rend l'onglet. `reuse` : un
/// onglet déjà sur cette page est repris et rechargé, au lieu d'un de plus à
/// chaque clic.
fn show(app: &AppHandle, url: &str, title: &str, project_id: &str, reuse: bool) -> Result<String, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("address refused: {url}"));
    }

    // One preview window **per project**, not per address: that's what gives a
    // project browser rather than one more window for every page.
    let label = format!("preview-{}", slug(project_id));

    if let Some(w) = app.get_window(&label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        if reuse {
            let cut = |s: &str| s.split('#').next().unwrap_or("").trim_end_matches('/').to_string();
            let known = snapshot(&label).0.into_iter().find(|t| !t.home && cut(&t.url) == cut(url));
            if let Some(tab) = known {
                preview_tab_select(app.clone(), label, tab.id.clone())?;
                if let (Some(wv), Ok(target)) = (app.get_webview(&tab.id), url.parse()) {
                    wv.navigate(target).map_err(|e| e.to_string())?;
                }
                return Ok(tab.id);
            }
        }
        // Window already there: the requested address becomes one more tab.
        return spawn_tab(app, &label, url, project_id);
    }

    let chrome_page = format!(
        "index.html?preview={}&title={}&project={}",
        q(url),
        q(title),
        q(project_id)
    );

    let window = WindowBuilder::new(app, &label)
        .title(format!("{title} — preview"))
        .inner_size(1180.0, 860.0)
        .min_inner_size(520.0, 360.0)
        .decorations(false)
        .background_color(bg(app))
        .center()
        .build()
        .map_err(|e| e.to_string())?;

    let (w, h) = logical_size(&window);
    window
        .add_child(
            WebviewBuilder::new(chrome_label(&label), WebviewUrl::App(chrome_page.into())),
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(w, h),
        )
        .map_err(|e| e.to_string())?;

    // Children don't follow the window: we realign them ourselves.
    let watcher = app.clone();
    let watched = label.clone();
    window.on_window_event(move |event| {
        if matches!(
            event,
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }
        ) {
            // Replace toutes les webviews de la rangée, une par une, sur le fil
            // de l'interface. Aucune commande n'est en cours pendant ce
            // temps-là — d'où le nom, qui est tout ce qui manquait.
            //
            // Ici et pas en tête du rappel : `Moved` part à chaque pixel d'un
            // déplacement à la souris, et nommer un rappel qui ne fait rien
            // ferait dire au guetteur « la dernière était
            // `preview:relayout` » pour le reste de la session.
            let _frame = crate::watch::enter("preview:relayout");
            relayout(&watcher, &watched);
        }
        if let tauri::WindowEvent::Destroyed = event {
            let _frame = crate::watch::enter("preview:destroyed");
            held(&insets()).remove(&watched);
            held(&registry()).remove(&watched);
        }
    });

    spawn_tab(app, &label, url, project_id)
}

// ------------------------------------------------------------------- tabs

#[tauri::command]
pub fn preview_tabs(label: String) -> Vec<Tab> {
    snapshot(&label).0
}

/// **`async` is mandatory.** Creating a webview from a synchronous command
/// blocks the main thread on Windows: the window is born white and frozen, or
/// nothing happens at all. We've paid for that once already.
#[tauri::command]
pub async fn preview_tab_open(
    app: AppHandle,
    label: String,
    url: String,
    project_id: String,
) -> Result<String, String> {
    // An empty address isn't an error: it's the request for a fresh tab.
    // Opening on the home screen rather than copying the current page is what
    // makes “one more tab” different from “the same thing twice” — nobody opens
    // a tab to re-read what they already have in front of them.
    if url.trim().is_empty() {
        return open_home(&app, &label, &project_id);
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("address refused: {url}"));
    }
    spawn_tab(&app, &label, &url, &project_id)
}

#[tauri::command]
pub fn preview_tab_select(app: AppHandle, label: String, id: String) -> Result<(), String> {
    {
        let mut reg = held(&registry());
        let tabs = reg
            .get_mut(&label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        tabs.active = tabs
            .list
            .iter()
            .position(|t| t.id == id)
            .ok_or("onglet inconnu")?;
    }
    relayout(&app, &label);
    announce(&app, &label);
    Ok(())
}

#[tauri::command]
pub fn preview_tab_close(app: AppHandle, label: String, id: String) -> Result<(), String> {
    let emptied = {
        let mut reg = held(&registry());
        let tabs = reg
            .get_mut(&label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        let Some(n) = tabs.list.iter().position(|t| t.id == id) else {
            return Ok(());
        };
        tabs.list.remove(n);
        if tabs.active >= n && tabs.active > 0 {
            tabs.active -= 1;
        }
        tabs.list.is_empty()
    };

    // The last tab takes the window with it, as in a browser. The gesture isn't
    // ambiguous: closing the last page means you've finished looking. Refusing
    // to close, as we did, left a window you couldn't empty and whose
    // resistance you didn't understand.
    //
    // Closing the window takes its webviews with it: nothing to close one by
    // one, and `Destroyed` empties the registry along the way.
    if emptied {
        if let Some(w) = app.get_window(&label) {
            let _ = w.close();
        }
        return Ok(());
    }

    if let Some(wv) = app.get_webview(&id) {
        let _ = wv.close();
    }
    relayout(&app, &label);
    announce(&app, &label);
    Ok(())
}

/// Reorders the tabs.
///
/// The order lives here with the rest: dragging in the interface is only a
/// gesture, the list stays the only truth.
#[tauri::command]
pub fn preview_tab_move(app: AppHandle, label: String, id: String, to: usize) -> Result<(), String> {
    {
        let mut reg = held(&registry());
        let tabs = reg
            .get_mut(&label)
            .ok_or_else(|| format!("no preview named {label}"))?;

        let from = tabs
            .list
            .iter()
            .position(|t| t.id == id)
            .ok_or("onglet inconnu")?;
        let to = to.min(tabs.list.len().saturating_sub(1));
        if from == to {
            return Ok(());
        }

        // The active tab is tracked by identity, not by rank: moving a tab must
        // never activate another one.
        let active_id = tabs.list.get(tabs.active).map(|t| t.id.clone());
        let moved = tabs.list.remove(from);
        tabs.list.insert(to, moved);
        if let Some(a) = active_id {
            if let Some(n) = tabs.list.iter().position(|t| t.id == a) {
                tabs.active = n;
            }
        }
    }
    announce(&app, &label);
    Ok(())
}

/// The name given to a tab. Empty = give it back to what the page says.
///
/// It goes nowhere on disk: it's **this tab** you're naming, and it won't exist
/// tomorrow. Naming a place durably means renaming a bookmark — the other
/// gesture, the other object.
#[tauri::command]
pub fn preview_tab_rename(app: AppHandle, label: String, id: String, name: String) {
    {
        let mut reg = held(&registry());
        if let Some(tabs) = reg.get_mut(&label) {
            if let Some(t) = tabs.list.iter_mut().find(|t| t.id == id) {
                t.name = name.trim().to_string();
            }
        }
    }
    announce(&app, &label);
}

/// The title, reported by the page: it alone knows its `<title>`.
#[tauri::command]
pub fn preview_tab_title(app: AppHandle, label: String, id: String, title: String) {
    {
        let mut reg = held(&registry());
        if let Some(tabs) = reg.get_mut(&label) {
            if let Some(t) = tabs.list.iter_mut().find(|t| t.id == id) {
                t.title = title;
            }
        }
    }
    announce(&app, &label);
}

// --------------------------------------------------------------- the active tab

/// The interface has measured the hole: we put the page in it, and keep the
/// margins to redo the computation alone on the next resize.
#[tauri::command]
pub fn preview_bounds(
    app: AppHandle,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if let Some(window) = app.get_window(&label) {
        let (w, h) = logical_size(&window);
        if w > 0.0 && h > 0.0 {
            held(&insets()).insert(
                label.clone(),
                Insets {
                    left: x,
                    top: y,
                    right: (w - x - width).max(0.0),
                    bottom: (h - y - height).max(0.0),
                },
            );
        }
    }
    // A home tab has no page to place, and that isn't an anomaly: we keep the
    // margins anyway, they'll serve for the first address.
    if let Ok(wv) = active_of(&app, &label) {
        set_rect(&wv, x, y, width, height);
    }
    Ok(())
}

/// Takes the active tab to this address.
///
/// **`async` is mandatory** since a home tab may have to materialise: that
/// creates a webview, and doing it from a synchronous command freezes the main
/// thread on Windows (see `preview_tab_open`).
#[tauri::command]
pub async fn preview_navigate(app: AppHandle, label: String, url: String) -> Result<(), String> {
    // A home tab has no page to take: it takes one. After which it's a tab like
    // the others, at the same rank, with the same identity — you don't see it
    // close and reopen.
    let materialize = {
        let reg = held(&registry());
        let tabs = reg
            .get(&label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        let tab = tabs.list.get(tabs.active).ok_or("aucun onglet")?;
        tab.home.then(|| (tab.id.clone(), tabs.project.clone()))
    };

    if let Some((id, project)) = materialize {
        attach(&app, &label, &id, &url, &project)?;
        {
            let mut reg = held(&registry());
            if let Some(tabs) = reg.get_mut(&label) {
                if let Some(t) = tabs.list.iter_mut().find(|t| t.id == id) {
                    t.home = false;
                    t.url = url.clone();
                }
            }
        }
        relayout(&app, &label);
        announce(&app, &label);
        return Ok(());
    }

    let target = url
        .parse()
        .map_err(|e| format!("adresse illisible : {e}"))?;
    active_of(&app, &label)?
        .navigate(target)
        .map_err(|e| e.to_string())
}

/// Gives the keyboard to the page.
///
/// Webviews are distinct surfaces: clicking a button in our bar leaves the
/// keyboard with us, so `Alt` never reached the page.
#[tauri::command]
pub fn preview_focus(app: AppHandle, label: String) -> Result<(), String> {
    active_of(&app, &label)?.set_focus().map_err(|e| e.to_string())
}

/// Arms or disarms the annotation layer. While it's off, `Alt` stays the
/// browser's key: we don't confiscate a shortcut without being asked.
#[tauri::command]
pub fn preview_annotate(app: AppHandle, label: String, on: bool) -> Result<(), String> {
    active_of(&app, &label)?
        .eval(&format!(
            "window.__betterVibesArm && window.__betterVibesArm({on})"
        ))
        .map_err(|e| e.to_string())
}

/// The microphone level, pushed into the page while recording. That's what
/// makes a mute microphone visible — an indicator spinning alone proves
/// nothing.
#[tauri::command]
pub fn preview_level(app: AppHandle, label: String, level: f64) -> Result<(), String> {
    active_of(&app, &label)?
        .eval(&format!(
            "window.__betterVibesLevel && window.__betterVibesLevel({level:.3})"
        ))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn preview_pins(
    app: AppHandle,
    label: String,
    pins: String,
    visible: bool,
) -> Result<(), String> {
    active_of(&app, &label)?
        .eval(&format!(
            "window.__betterVibesPins && window.__betterVibesPins({pins},{visible})"
        ))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn preview_reveal(app: AppHandle, label: String, selector: String) -> Result<(), String> {
    let arg = serde_json::to_string(&selector).unwrap_or_else(|_| "\"\"".into());
    active_of(&app, &label)?
        .eval(&format!(
            "window.__betterVibesReveal && window.__betterVibesReveal({arg})"
        ))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn preview_history(app: AppHandle, label: String, action: String) -> Result<(), String> {
    let js = match action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        other => return Err(format!("action inconnue : {other}")),
    };
    active_of(&app, &label)?.eval(js).map_err(|e| e.to_string())
}

/// Photographs the designated element, as it is at the moment of the gesture.
///
/// The rectangle arrives in CSS pixels relative to the page. Translating it
/// into screen coordinates takes three additions, and that's where the work is:
/// window position, our chrome's margins, scale factor.
#[tauri::command]
pub async fn preview_shot(
    app: AppHandle,
    store: tauri::State<'_, crate::projects::SharedStore>,
    label: String,
    project_id: String,
    stamp: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<String, String> {
    let root = held(&store)
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;

    let window = app
        .get_window(&label)
        .ok_or_else(|| format!("no preview named {label}"))?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let origin = window
        .inner_position()
        .map_err(|e| format!("unreadable window position: {e}"))?;

    let i = held(&insets())
        .get(&label)
        .copied()
        .unwrap_or(Insets {
            top: CHROME_H,
            ..Default::default()
        });

    let sx = origin.x as f64 + (i.left + x) * scale;
    let sy = origin.y as f64 + (i.top + y) * scale;
    let sw = width * scale;
    let sh = height * scale;

    // A readable timestamp makes a readable file name: you find the capture in
    // the folder without going through the application.
    let slug: String = stamp
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();

    tauri::async_runtime::spawn_blocking(move || {
        crate::shots::grab(
            &root,
            slug.trim_matches('-'),
            sx as i64,
            sy as i64,
            sw as i64,
            sh as i64,
        )
    })
    .await
    .map_err(|e| format!("capture interrompue : {e}"))?
}
