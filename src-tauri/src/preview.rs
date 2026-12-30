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
//! The page can't talk to us at all. Our script can: it lives in a world of its
//! own inside the page (`cdp::equip`), with a channel that exists only there.
//! Windows only — elsewhere the page is shown without our script, so without
//! voice annotation. Links and popups still work (`builder.on_new_window`).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cdp::{self, Start, Told};
use crate::desk;
use crate::device;
use crate::held::held;
use crate::identity;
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
    /// Une page est en route.
    pub loading: bool,
    pub zoom: f64,
    /// L'appareil imité (`device.rs`). Vide : la fenêtre telle qu'elle est.
    pub device: String,
    /// L'identité dont il a les sessions (`identity.rs`). Vide : celle par
    /// défaut. Fixée à la naissance de sa page : en changer, c'est en refaire une.
    pub identity: String,
    /// Où on allait, et d'où l'on venait : où revenir quand une session expirée
    /// a mené à la page de connexion.
    #[serde(skip)]
    wanted: String,
    #[serde(skip)]
    from: String,
    /// La dernière session rouverte ici. Un site qui renvoie sans fin à la
    /// connexion ne doit pas nous y faire tourner avec lui.
    #[serde(skip)]
    revived: Option<std::time::Instant>,
    /// Sa webview existe, ou est en train de naître. Un onglet retrouvé d'une
    /// fois sur l'autre dort jusqu'à ce qu'on aille dessus : dix pages rouvertes
    /// d'un coup, c'est dix processus pour en regarder une.
    #[serde(skip)]
    awake: bool,
    /// D'où parle notre script dans la page affichée.
    #[serde(skip)]
    world: Option<i64>,
    /// La place de la page dans la fenêtre, et sa réduction : ce qu'il faut pour
    /// photographier un de ses éléments.
    #[serde(skip)]
    spot: (f64, f64, f64),
}

impl Tab {
    fn new(id: &str, url: &str) -> Self {
        Self {
            id: id.into(),
            url: url.into(),
            title: String::new(),
            name: String::new(),
            home: url.is_empty(),
            loading: false,
            zoom: 1.0,
            device: String::new(),
            identity: String::new(),
            wanted: String::new(),
            from: String::new(),
            revived: None,
            awake: false,
            world: None,
            spot: (0.0, 0.0, 1.0),
        }
    }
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
    /// Le micro d'annotation est armé : à redire à chaque page qui arrive.
    armed: bool,
    /// Les onglets fermés, le dernier à la fin : Ctrl+Maj+T.
    closed: Vec<(usize, Kept)>,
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

/// L'onglet affiché, une fois sa webview née : un onglet qu'on vient de réveiller
/// met une seconde à l'être. **Jamais depuis le fil de l'interface**, qui la crée.
fn born(app: &AppHandle, label: &str) -> Result<tauri::webview::Webview, String> {
    let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match active_of(app, label) {
            Err(e) if std::time::Instant::now() > end => return Err(e),
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(50)),
            ok => return ok,
        }
    }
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
        json!({ "tabs": list, "active": active }),
    );
    remember(app, label);
}

/// Change un onglet, et le dit. Rien si l'onglet n'est plus là.
fn change(app: &AppHandle, label: &str, id: &str, f: impl FnOnce(&mut Tab)) {
    {
        let mut reg = held(&registry());
        let Some(t) = reg.get_mut(label).and_then(|t| t.list.iter_mut().find(|t| t.id == id)) else { return };
        f(t);
    }
    announce(app, label);
}

// ---------------------------------------------------- d'une fois sur l'autre

/// Ce qu'on garde d'un onglet : de quoi le rouvrir.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Kept {
    url: String,
    name: String,
    title: String,
    device: String,
    identity: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Session {
    tabs: Vec<Kept>,
    active: usize,
}

/// Au-delà, on ne garde que les plus à droite : personne ne relit trente onglets.
const KEPT: usize = 30;

fn keep(t: &Tab) -> Kept {
    Kept { url: t.url.clone(), name: t.name.clone(), title: t.title.clone(), device: t.device.clone(), identity: t.identity.clone() }
}

fn session_of(tabs: &Tabs) -> Session {
    let web = |t: &&Tab| !t.home && t.url.starts_with("http");
    let all: Vec<&Tab> = tabs.list.iter().filter(web).collect();
    let from = all.len().saturating_sub(KEPT);
    let active = tabs.list.iter().take(tabs.active).filter(web).count();
    Session { tabs: all[from..].iter().map(|t| keep(t)).collect(), active: active.saturating_sub(from) }
}

fn sessions_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("preview-tabs.json"))
}

/// Les onglets de chaque projet, tels qu'ils sont sur le disque.
fn sessions(app: &AppHandle) -> &'static Mutex<HashMap<String, Session>> {
    static S: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    S.get_or_init(|| {
        let read = sessions_file(app).and_then(|p| std::fs::read_to_string(p).ok());
        Mutex::new(read.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default())
    })
}

/// Retient les onglets de cette fenêtre. L'écriture suit, sur son propre fil :
/// on est souvent ici sur celui de l'interface.
fn remember(app: &AppHandle, label: &str) {
    let (project, now) = {
        let reg = held(&registry());
        let Some(t) = reg.get(label).filter(|t| !t.project.is_empty()) else { return };
        (t.project.clone(), session_of(t))
    };
    {
        let mut all = held(sessions(app));
        if all.get(&project) == Some(&now) {
            return;
        }
        all.insert(project, now);
    }
    static WRITING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if WRITING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        // Avant de lire : un changement pendant l'écriture en redemande une.
        WRITING.store(false, std::sync::atomic::Ordering::SeqCst);
        flush(&app);
    });
}

fn flush(app: &AppHandle) {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = held(&ONE);
    let text = serde_json::to_string(&*held(sessions(app)));
    if let (Some(path), Ok(text)) = (sessions_file(app), text) {
        if let Err(e) = crate::fsx::write_atomic(path, text) {
            log::warn!("[preview] onglets non gardés : {e}");
        }
    }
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
            place(label, tab, &wv, i.left, i.top, w - i.left - i.right, h - i.top - i.bottom);
        } else {
            // Hidden, not destroyed: you come back and the page is intact.
            let _ = wv.hide();
        }
    }
}

/// Où va la page dans la place qu'elle a, et à quelle échelle : toute la place,
/// ou un téléphone au milieu, réduit s'il est plus haut que la fenêtre.
fn fit(device: Option<&device::Device>, x: f64, y: f64, w: f64, h: f64) -> (f64, f64, f64, f64, f64) {
    let Some(d) = device else { return (x, y, w, h, 1.0) };
    let (dw, dh) = (d.width as f64, d.height as f64);
    let scale = (w / dw).min(h / dh).clamp(0.1, 1.0);
    let (pw, ph) = ((dw * scale).floor(), (dh * scale).floor());
    ((x + (w - pw) / 2.0).floor(), (y + (h - ph) / 2.0).floor(), pw, ph, scale)
}

fn place(label: &str, tab: &Tab, wv: &tauri::webview::Webview, x: f64, y: f64, w: f64, h: f64) {
    let device = device::find(&tab.device);
    let (x, y, w, h, scale) = fit(device.as_ref(), x, y, w, h);
    set_rect(wv, x, y, w, h);
    let was = {
        let mut reg = held(&registry());
        let Some(t) = reg.get_mut(label).and_then(|t| t.list.iter_mut().find(|t| t.id == tab.id)) else { return };
        std::mem::replace(&mut t.spot, (x, y, scale))
    };
    if let Some(d) = device.filter(|_| (was.2 - scale).abs() > 0.001) {
        let (m, params) = d.metrics(scale);
        cdp::post(wv, m, params);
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
fn open_home(app: &AppHandle, label: &str, project_id: &str, identity: &str) -> Result<String, String> {
    let id = {
        let mut reg = held(&registry());
        let tabs = reg.entry(label.to_string()).or_default();
        if tabs.project.is_empty() {
            tabs.project = project_id.to_string();
        }
        tabs.next += 1;
        let id = format!("{label}-tab{}", tabs.next);
        tabs.list.push(Tab { identity: identity.into(), ..Tab::new(&id, "") });
        tabs.active = tabs.list.len() - 1;
        id
    };

    relayout(app, label);
    announce(app, label);
    Ok(id)
}

/// Lays a tab's webview down and wires it to the window.
///
/// Shared by direct opening, by materialising a home tab, by waking a tab from
/// last time and by a page's popup: all must produce exactly the same tab,
/// script included. Writing this twice is a guarantee that one day one of them
/// will have lost the annotation.
fn attach(app: &AppHandle, label: &str, id: &str, start: Start, project_id: &str, identity: &str, device: &str) -> Result<(), String> {
    match build(app, label, id, &start, project_id, identity) {
        Ok(wv) if cdp::available() => {
            let orders = device::find(device).map(|d| {
                let mut o = d.orders(1.0);
                o.push(d.finger());
                o
            });
            let (told, win, me) = (app.clone(), label.to_string(), id.to_string());
            cdp::equip(&wv, ANNOTATE.into(), orders.unwrap_or_default(), start, Arc::new(move |t| heard(&told, &win, &me, t)))
        }
        Ok(_) => Ok(()),
        Err(e) => {
            // La page qui a demandé cette fenêtre attend une réponse.
            if let Start::Popup(p) = start {
                let _ = app.run_on_main_thread(move || p.refuse());
            }
            Err(e)
        }
    }
}

fn build(app: &AppHandle, label: &str, id: &str, start: &Start, project_id: &str, identity: &str) -> Result<tauri::webview::Webview, String> {
    let window = app
        .get_window(label)
        .ok_or_else(|| format!("no window {label}"))?;

    let mut target: tauri::Url = "about:blank".parse().expect("adresse fixe");
    if let Start::Go(url) = start {
        let url = url.parse().map_err(|e| format!("adresse illisible : {e}"))?;
        // Sous Windows, la vraie page attend que l'onglet soit équipé.
        if !cdp::available() {
            target = url;
        }
    }

    let (titled, win, me) = (app.clone(), label.to_string(), id.to_string());
    let mut builder = WebviewBuilder::new(id, WebviewUrl::External(target))
        // Donner le clavier à une page posée sur un autre bureau y emmènerait.
        .focused(desk::with_me(&window))
        .on_document_title_changed(move |_, title| change(&titled, &win, &me, |t| t.title = title));

    // Ailleurs que sous Windows, ce que `cdp::equip` ne nous dira pas.
    if !cdp::available() {
        let (notify, win, me) = (app.clone(), label.to_string(), id.to_string());
        let (loads, win2, me2) = (app.clone(), label.to_string(), id.to_string());
        let (opens, win3, me3) = (app.clone(), label.to_string(), id.to_string());
        builder = builder
            // The address bar follows the page, not the other way round: it's
            // the page that says where it went, including when a link took it
            // there.
            .on_navigation(move |u| {
                // Sur le fil de l'interface, et prend le registre en bloquant :
                // nommé, sinon le guetteur dirait « aucune commande en cours »
                // pendant qu'il le tient.
                let _frame = crate::watch::enter("preview:on_navigation");
                change(&notify, &win, &me, |t| t.url = u.to_string());
                true
            })
            .on_page_load(move |_, p| {
                let on = matches!(p.event(), tauri::webview::PageLoadEvent::Started);
                change(&loads, &win2, &me2, |t| t.loading = on);
            })
            .on_new_window(move |url, features| {
                if !matches!(url.scheme(), "http" | "https") {
                    return tauri::webview::NewWindowResponse::Deny;
                }
                // Une petite fenêtre — « Se connecter avec Google » — garde le
                // lien avec la page qui l'ouvre.
                if features.size().is_some() {
                    return tauri::webview::NewWindowResponse::Allow;
                }
                beside(&opens, &win3, &me3, Start::Go(url.to_string()), url.as_str(), true);
                tauri::webview::NewWindowResponse::Deny
            });
    }

    #[cfg(windows)]
    if let Start::Popup(p) = start {
        builder = builder.with_environment(p.environment());
    }

    // **One cookie jar per project — and per identity** (`identity.rs`), for the
    // same reason one step down: two accounts on one site, side by side.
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
    if let Some(dir) = profile(app, project_id, identity) {
        builder = builder.data_directory(dir);
    }

    let (w, h) = logical_size(&window);
    window
        .add_child(
            builder,
            LogicalPosition::new(0.0, CHROME_H),
            LogicalSize::new(w, (h - CHROME_H).max(1.0)),
        )
        .map_err(|e| e.to_string())
}

/// Réveille l'onglet actif s'il dort encore.
fn wake(app: &AppHandle, label: &str) -> Result<(), String> {
    let (id, url, project, device, identity) = {
        let mut reg = held(&registry());
        let Some(tabs) = reg.get_mut(label) else { return Ok(()) };
        let project = tabs.project.clone();
        let active = tabs.active;
        let Some(t) = tabs.list.get_mut(active).filter(|t| !t.home && !t.awake) else { return Ok(()) };
        // Sous le même verrou : deux réveils à la fois feraient deux pages.
        t.awake = true;
        (t.id.clone(), t.url.clone(), project, t.device.clone(), t.identity.clone())
    };
    let done = attach(app, label, &id, Start::Go(url), &project, &identity, &device);
    if done.is_err() {
        change(app, label, &id, |t| t.awake = false);
    }
    done
}

/// Ce qu'une page, ou notre script en elle, vient de dire. **Sur le fil de
/// l'interface** : ce qui crée ou ferme une webview part sur un autre.
fn heard(app: &AppHandle, label: &str, id: &str, told: Told) -> bool {
    let _frame = crate::watch::enter("preview:heard");
    match told {
        Told::Message(world, said) => {
            if let Ok(v) = serde_json::from_str::<Value>(&said) {
                script_said(app, label, id, world, v);
            }
        }
        // `about:blank` est la page d'attente d'un onglet qu'on équipe.
        Told::Loading(Some(url)) if url != "about:blank" => change(app, label, id, |t| {
            // Une redirection repart d'ici sans être finie : on garde où l'on
            // allait vraiment.
            if !t.loading {
                t.from = std::mem::replace(&mut t.wanted, url.clone());
            }
            t.loading = true;
            t.url = url;
        }),
        Told::Loading(None) => {
            change(app, label, id, |t| t.loading = false);
            expired(app, label, id);
        }
        Told::Source(url) if url.starts_with("http") => {
            let mut moved = false;
            change(app, label, id, |t| {
                // Une application qui change d'adresse sans recharger.
                if !t.loading && t.url != url {
                    t.from = std::mem::replace(&mut t.wanted, url.clone());
                    moved = true;
                }
                t.url = url;
            });
            if moved {
                expired(app, label, id);
            }
        }
        Told::Loading(_) | Told::Source(_) => {}
        Told::Zoom(z) => change(app, label, id, |t| t.zoom = z),
        Told::Popup(popup, url) => beside(app, label, id, Start::Popup(popup), &url, true),
        Told::Closed => {
            let (app, label, id) = (app.clone(), label.to_string(), id.to_string());
            std::thread::spawn(move || close(&app, &label, &id));
        }
        Told::Key { vk, ctrl, shift, alt } => {
            let Some(what) = shortcut(vk, ctrl, shift, alt) else { return false };
            let (app, label) = (app.clone(), label.to_string());
            std::thread::spawn(move || {
                if let Err(e) = perform(&app, &label, &what) {
                    log::warn!("[preview] {what} : {e}");
                }
            });
            return true;
        }
    }
    false
}

/// La page vient-elle d'arriver à la connexion du compte lié à son identité ?
/// Sa session a expiré : on la rouvre, et on ramène l'onglet où il allait.
///
/// Rien d'autre ne déclenche ça : ni une identité sans compte, ni un compte que
/// le site a refusé, ni une déconnexion demandée.
fn expired(app: &AppHandle, label: &str, id: &str) {
    if !cdp::available() {
        return;
    }
    let (app, label, id) = (app.clone(), label.to_string(), id.to_string());
    std::thread::spawn(move || {
        let Some((project, tab)) = tab_of(&label, &id) else { return };
        let Ok(who) = identity::by_id(&app, &project, &tab.identity) else { return };
        let Some(entry) = identity::linked(&app, &project, &who) else { return };
        if !crate::browser::at_login(&entry, &tab.url)
            || crate::browser::leaves(&tab.wanted)
            || crate::browser::leaves(&tab.from)
            || tab.revived.is_some_and(|t| t.elapsed().as_secs() < 60)
            || crate::vault::paused(&app, &entry.id)
        {
            return;
        }
        // Où il allait, sinon d'où il venait ; jamais la connexion elle-même.
        let back = [&tab.wanted, &tab.from]
            .into_iter()
            .enumerate()
            // La page demandée vaut où qu'elle soit : un site peut faire se
            // connecter ailleurs que chez lui. Celle d'avant, seulement si elle
            // est du même site : on a pu en partir exprès.
            .find(|(n, u)| (*n == 0 && u.starts_with("http") || crate::vault::fits(&entry.url, u)) && !crate::browser::at_login(&entry, u))
            .map(|(_, u)| u)
            .and_then(|u| u.parse().ok());
        let Some(wv) = app.get_webview(&id) else { return };
        change(&app, &label, &id, |t| t.revived = Some(std::time::Instant::now()));
        let done = crate::browser::reopen_tab(wv, &project, &who, &entry, back.as_ref());
        let said = match done {
            Ok(true) => json!({ "account": entry.name }),
            Ok(false) => return,
            Err(e) => json!({ "account": entry.name, "error": e }),
        };
        let _ = app.emit_to(chrome_label(&label).as_str(), "preview://revived", said);
    });
}

fn tab_of(label: &str, id: &str) -> Option<(String, Tab)> {
    let reg = held(&registry());
    let tabs = reg.get(label)?;
    Some((tabs.project.clone(), tabs.list.iter().find(|t| t.id == id)?.clone()))
}

fn script_said(app: &AppHandle, label: &str, id: &str, world: i64, mut v: Value) {
    let phase = v.get("phase").and_then(Value::as_str).unwrap_or("").to_string();
    match phase.as_str() {
        "hello" => {
            let armed = {
                let mut reg = held(&registry());
                let Some(tabs) = reg.get_mut(label) else { return };
                if let Some(t) = tabs.list.iter_mut().find(|t| t.id == id) {
                    t.world = Some(world);
                }
                tabs.armed
            };
            if armed {
                in_world(app, id, world, "window.__betterVibesArm(true)");
            }
        }
        "open" => {
            let url = v.get("url").and_then(Value::as_str).unwrap_or("").to_string();
            // On n'ouvre que ce qui se navigue.
            if url.starts_with("http://") || url.starts_with("https://") {
                let focus = v.get("focus").and_then(Value::as_bool).unwrap_or(true);
                beside(app, label, id, Start::Go(url.clone()), &url, focus);
            }
        }
        _ => {
            // D'où ça vient, c'est nous qui le savons : pas la page.
            let project = held(&registry()).get(label).map(|t| t.project.clone()).unwrap_or_default();
            v["project"] = json!(project);
            v["tab"] = json!(id);
            let _ = app.emit_to(chrome_label(label).as_str(), "preview://annotate", v);
        }
    }
}

/// Fait dire quelque chose à notre script, dans son monde.
fn in_world(app: &AppHandle, id: &str, world: i64, js: &str) {
    if let Some(wv) = app.get_webview(id) {
        cdp::post(&wv, "Runtime.evaluate", json!({ "expression": js, "contextId": world }));
    }
}

/// La même chose dans l'onglet affiché. Rien tant qu'aucune page n'y est.
fn in_active(app: &AppHandle, label: &str, js: &str) {
    let at = {
        let reg = held(&registry());
        reg.get(label).and_then(|t| t.list.get(t.active)).and_then(|t| Some((t.id.clone(), t.world?)))
    };
    if let Some((id, world)) = at {
        in_world(app, &id, world, js);
    }
}

/// Un onglet demandé par une page, rangé à côté d'elle.
///
/// Sur son propre fil : on est ici sur celui de l'interface, au milieu d'un
/// événement du navigateur, et créer une webview l'attendrait.
fn beside(app: &AppHandle, label: &str, from: &str, start: Start, url: &str, focus: bool) {
    let (app, label, from, url) = (app.clone(), label.to_string(), from.to_string(), url.to_string());
    std::thread::spawn(move || {
        // Un onglet ouvert depuis un téléphone est un téléphone, et il garde les
        // sessions de la page d'où il vient.
        let (project, device, identity) = {
            let reg = held(&registry());
            let t = reg.get(&label);
            (
                t.map(|t| t.project.clone()).unwrap_or_default(),
                t.and_then(|t| t.list.iter().find(|t| t.id == from)).map(|t| t.device.clone()).unwrap_or_default(),
                t.and_then(|t| t.list.iter().find(|t| t.id == from)).map(|t| t.identity.clone()).unwrap_or_default(),
            )
        };
        if let Err(e) = spawn_tab_at(&app, &label, start, &url, &project, &identity, &device, Some(&from), focus) {
            log::warn!("[preview] onglet refusé : {e}");
        }
    });
}

// ------------------------------------------------------------ les raccourcis

/// Ce que demande une touche, avec les mêmes gestes que partout ailleurs. Le
/// navigateur garde les siens : recharger, chercher, zoomer, outils de
/// développement. Jumeau dans `src/windows/Preview.tsx`, pour quand le clavier
/// est dans notre barre.
fn shortcut(vk: u32, ctrl: bool, shift: bool, alt: bool) -> Option<String> {
    // Ctrl+Alt est AltGr : une lettre, pas un raccourci.
    let what = match (ctrl, alt, shift, vk) {
        (true, false, false, 0x54) => "new",          // T
        (true, false, true, 0x54) => "reopen",        // Maj+T
        (true, false, false, 0x57 | 0x73) => "close", // W, F4
        (true, false, false, 0x09 | 0x22) => "next",  // Tab, Page suivante
        (true, false, true, 0x09) | (true, false, false, 0x21) => "previous",
        (true, false, false, 0x4C) | (false, true, false, 0x44) | (false, false, false, 0x75) => "address", // L, Alt+D, F6
        (true, false, false, n @ 0x31..=0x39) => return Some(format!("tab:{}", n - 0x30)),
        _ => return None,
    };
    Some(what.into())
}

/// Les crans du zoom, ceux de Chrome.
const ZOOMS: &[f64] = &[0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0];

fn zoomed(now: f64, up: bool) -> f64 {
    if up {
        ZOOMS.iter().copied().find(|z| *z > now + 0.01).unwrap_or(5.0)
    } else {
        ZOOMS.iter().rev().copied().find(|z| *z < now - 0.01).unwrap_or(0.25)
    }
}

/// Jamais depuis le fil de l'interface : certains gestes créent une page.
fn perform(app: &AppHandle, label: &str, what: &str) -> Result<(), String> {
    let (list, active) = snapshot(label);
    let here = list.get(active).ok_or("aucun onglet")?;
    let go = |n: usize| list.get(n).map_or(Ok(()), |t| select(app, label, &t.id));
    match what {
        "new" => {
            let project = held(&registry()).get(label).map(|t| t.project.clone()).unwrap_or_default();
            // Un nouvel onglet reste dans l'identité où l'on est.
            open_home(app, label, &project, &here.identity)?;
            to_bar(app, label);
            Ok(())
        }
        "close" => close(app, label, &here.id),
        "reopen" => reopen(app, label),
        "next" => go((active + 1) % list.len()),
        "previous" => go((active + list.len() - 1) % list.len()),
        "address" => {
            to_bar(app, label);
            Ok(())
        }
        // Un accueil n'a pas de page.
        "zoom-in" | "zoom-out" | "zoom-reset" | "back" | "forward" | "reload" | "stop" | "devtools" if here.home => Ok(()),
        "zoom-in" | "zoom-out" | "zoom-reset" => {
            let z = if what == "zoom-reset" { 1.0 } else { zoomed(here.zoom, what == "zoom-in") };
            born(app, label)?.set_zoom(z).map_err(|e| e.to_string())?;
            change(app, label, &here.id, |t| t.zoom = z);
            Ok(())
        }
        "back" | "forward" | "reload" | "stop" | "devtools" => cdp::button(&born(app, label)?, what),
        other => match other.strip_prefix("tab:").and_then(|n| n.parse::<usize>().ok()) {
            // Neuf : le dernier, quel que soit leur nombre.
            Some(9) => go(list.len() - 1),
            Some(n) if n > 0 => go(n - 1),
            _ => Err(format!("action inconnue : {other}")),
        },
    }
}

/// Rend le clavier à notre barre d'adresse.
fn to_bar(app: &AppHandle, label: &str) {
    if let Some(chrome) = app.get_webview(&chrome_label(label)) {
        let _ = chrome.set_focus();
    }
    let _ = app.emit_to(chrome_label(label).as_str(), "preview://address", ());
}

#[tauri::command]
pub async fn preview_do(app: AppHandle, label: String, what: String) -> Result<(), String> {
    perform(&app, &label, &what)
}

/// Montre l'onglet affiché comme sur cet appareil. Vide : la fenêtre.
///
/// La page est rechargée : un site choisit sa version à l'arrivée.
#[tauri::command]
pub async fn preview_device(app: AppHandle, label: String, device: String) -> Result<(), String> {
    if !cdp::available() {
        return Err("imiter un téléphone ne marche que sous Windows pour l'instant".into());
    }
    if !device.is_empty() && device::find(&device).is_none() {
        return Err(format!("appareil inconnu : {device}"));
    }
    let wv = born(&app, &label)?;
    change(&app, &label, wv.label(), |t| {
        t.device = device.clone();
        // Aucune échelle connue : `place` la redira.
        t.spot.2 = 0.0;
    });
    let orders = match device::find(&device) {
        Some(d) => {
            let mut o = d.orders(1.0);
            o.push(d.finger());
            o
        }
        None => device::release(),
    };
    for (m, params) in orders {
        cdp::post(&wv, m, params);
    }
    relayout(&app, &label);
    cdp::button(&wv, "reload")
}

/// A project id reduced to what makes a folder name or a window label. The same
/// on both sides, so a window can be tied to its cookie jar by looking at them.
fn slug(project_id: &str) -> String {
    project_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

/// Le dossier de navigateur d'une identité : ses cookies, ses sessions, son
/// cache. Celle par défaut (`identity` vide) a celui du projet, le seul d'avant.
/// Les pages des agents (`browser.rs`) s'ouvrent dans les mêmes.
pub fn profile(app: &AppHandle, project_id: &str, identity: &str) -> Option<std::path::PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join("browser").join(folder(project_id, identity)))
}

/// Le tiret ne peut venir ni d'un projet ni d'une identité (`slug`) : deux
/// identités ne tombent jamais dans le même dossier.
fn folder(project_id: &str, identity: &str) -> String {
    match slug(identity).as_str() {
        "" => slug(project_id),
        i => format!("{}-{i}", slug(project_id)),
    }
}

/// Opens a tab in an existing window and makes it active.
fn spawn_tab(app: &AppHandle, label: &str, url: &str, project_id: &str, identity: &str) -> Result<String, String> {
    spawn_tab_at(app, label, Start::Go(url.into()), url, project_id, identity, "", None, true)
}

/// Un onglet, posé où il faut et actif ou non.
///
/// Deux paramètres que l'ouverture directe n'a jamais eu à se poser, et qu'un
/// lien impose : **d'où il vient** et **s'il prend la main**. Un onglet né d'un
/// lien se range à côté de celui qui l'a ouvert — c'est ce que fait un
/// navigateur, et le retrouver au bout d'une rangée de dix serait le perdre. Et
/// le clic molette met de côté sans partir : il n'active pas.
#[allow(clippy::too_many_arguments)]
fn spawn_tab_at(
    app: &AppHandle,
    label: &str,
    start: Start,
    url: &str,
    project_id: &str,
    identity: &str,
    device: &str,
    after: Option<&str>,
    focus: bool,
) -> Result<String, String> {
    // Rangé avant de naître : ce que la page raconte dès sa première seconde
    // doit trouver son onglet.
    let (id, was) = {
        let mut reg = held(&registry());
        let tabs = reg.entry(label.to_string()).or_default();
        if tabs.project.is_empty() {
            tabs.project = project_id.to_string();
        }
        tabs.next += 1;
        let id = format!("{label}-tab{}", tabs.next);
        let was = tabs.list.get(tabs.active).map(|t| t.id.clone());
        let at = after
            .and_then(|src| tabs.list.iter().position(|t| t.id == src))
            .map_or(tabs.list.len(), |i| i + 1);
        let tab = Tab { home: false, awake: true, device: device.into(), identity: identity.into(), ..Tab::new(&id, url) };
        tabs.list.insert(at, tab);
        // Insérer avant l'actif décale son indice : sans ça, ouvrir un onglet
        // en arrière-plan faisait sauter la rangée sur le voisin.
        if focus {
            tabs.active = at;
        } else if at <= tabs.active && tabs.list.len() > 1 {
            tabs.active += 1;
        }
        (id, was)
    };

    if let Err(e) = attach(app, label, &id, start, project_id, identity, device) {
        {
            let mut reg = held(&registry());
            if let Some(tabs) = reg.get_mut(label) {
                tabs.list.retain(|t| t.id != id);
                tabs.active = was
                    .and_then(|w| tabs.list.iter().position(|t| t.id == w))
                    .unwrap_or(0);
            }
        }
        announce(app, label);
        return Err(e);
    }

    relayout(app, label);
    announce(app, label);
    Ok(id)
}

#[tauri::command]
pub async fn open_preview(
    app: AppHandle,
    url: String,
    title: String,
    project_id: String,
) -> Result<(), String> {
    show(&app, &url, &title, &project_id, "", false).map(|_| ())
}

/// **Le bouton « Ouvrir dans le navigateur pour tester ».**
///
/// L'aperçu du projet sur la bonne page, et connecté avec ce compte du coffre
/// si la session n'est pas ouverte, dans l'identité demandée. Les serveurs, eux, sont lancés avant par le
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
    identity: Option<String>,
    profile: Option<String>,
) -> Result<Option<crate::browser::SignedIn>, String> {
    let target = url.parse().map_err(|e| format!("adresse illisible : {e}"))?;
    // Avant d'ouvrir : un compte ou une identité inconnus se disent tout de suite.
    let said = |s: &Option<String>| s.as_deref().unwrap_or("").trim().to_string();
    let (who, entry) = identity::for_test(&app, &project_id, &said(&profile), &said(&identity), &said(&account))?;
    if who.temp {
        identity::touch(&app, &project_id, &who.id);
    }
    let id = show(&app, &url, &title, &project_id, &who.id, true)?;
    if !crate::cdp::available() {
        if entry.is_none() {
            return Ok(None);
        }
        return Err("page ouverte, mais la connexion automatique ne marche que sous Windows pour l'instant".into());
    }
    let wv = app.get_webview(&id).ok_or("onglet disparu")?;
    tauri::async_runtime::spawn_blocking(move || match entry {
        Some(entry) => crate::browser::bring(wv, &project_id, &who.id, &entry, &target).map(Some),
        // Rien à taper : on regarde seulement si la page réclame une connexion.
        None => Ok(crate::browser::turned_away(wv, &target).then_some(crate::browser::SignedIn::Out)),
    })
    .await
    .map_err(|e| format!("connexion interrompue : {e}"))?
}

/// Montre une adresse dans l'aperçu du projet et rend l'onglet. `reuse` : un
/// onglet déjà sur cette page est repris et rechargé, au lieu d'un de plus à
/// chaque clic.
fn show(app: &AppHandle, url: &str, title: &str, project_id: &str, identity: &str, reuse: bool) -> Result<String, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("address refused: {url}"));
    }

    // One preview window **per project**, not per address: that's what gives a
    // project browser rather than one more window for every page.
    let label = format!("preview-{}", slug(project_id));

    if let Some(w) = app.get_window(&label) {
        if desk::with_me(&w) {
            let _ = w.unminimize();
            let _ = w.set_focus();
        } else {
            // Sur un autre bureau : l'onglet s'y ajoute, l'humain reste où il est.
            let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
        if reuse {
            let cut = |s: &str| s.split('#').next().unwrap_or("").trim_end_matches('/').to_string();
            let known = snapshot(&label).0.into_iter().find(|t| !t.home && t.identity == identity && cut(&t.url) == cut(url));
            if let Some(tab) = known {
                select(app, &label, &tab.id)?;
                if let (Some(wv), Ok(target)) = (app.get_webview(&tab.id), url.parse()) {
                    wv.navigate(target).map_err(|e| e.to_string())?;
                }
                return Ok(tab.id);
            }
        }
        // Window already there: the requested address becomes one more tab.
        return spawn_tab(app, &label, url, project_id, identity);
    }
    follow(app);

    let chrome_page = format!(
        "index.html?preview={}&title={}&project={}",
        q(url),
        q(title),
        q(project_id)
    );

    // Le bureau du projet, si l'humain n'y est pas.
    let away = desk::elsewhere(app, project_id);
    let window = WindowBuilder::new(app, &label)
        .visible(away.is_none())
        .focused(away.is_none())
        .title(format!("{title} — preview"))
        .inner_size(1180.0, 860.0)
        .min_inner_size(520.0, 360.0)
        .decorations(false)
        .background_color(bg(app))
        .center()
        .build()
        .map_err(|e| e.to_string())?;

    if let (Some(to), Some(id)) = (away, desk::handle(&window)) {
        // Elle naît ici, et ne se déplace qu'affichée : voilée le temps du trajet.
        desk::veil(id, true);
        let _ = window.show();
        if !desk::send(id, to) {
            log::warn!("[preview] l'aperçu n'a pas pu rejoindre le bureau de son projet");
        }
        desk::veil(id, false);
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }

    let (w, h) = logical_size(&window);
    window
        .add_child(
            WebviewBuilder::new(chrome_label(&label), WebviewUrl::App(chrome_page.into())).focused(away.is_none()),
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
            // L'application s'arrête peut-être avec cette fenêtre.
            flush(&watcher);
        }
    });

    // Les onglets de la dernière fois, endormis, puis la page demandée — la
    // même si elle y était déjà.
    let same = |a: &str| a.split('#').next() == url.split('#').next();
    let known = {
        let mut back = held(sessions(app)).get(project_id).cloned().unwrap_or_default();
        // Un onglet d'une identité supprimée ne revient pas : rouvert dans une
        // autre, il montrerait la page d'un autre compte sans le dire.
        if let Ok(all) = identity::list(app, project_id) {
            back.tabs.retain(|k| all.iter().any(|i| i.id == k.identity));
        }
        let mut reg = held(&registry());
        let tabs = reg.entry(label.clone()).or_default();
        tabs.project = project_id.to_string();
        for k in back.tabs {
            tabs.next += 1;
            let id = format!("{label}-tab{}", tabs.next);
            tabs.list.push(asleep(&id, k));
        }
        tabs.list.iter().find(|t| t.identity == identity && same(&t.url)).map(|t| t.id.clone())
    };
    match known {
        Some(id) => select(app, &label, &id).map(|_| id),
        None => spawn_tab(app, &label, url, project_id, identity),
    }
}

/// Un onglet retrouvé : à sa place, sans page tant qu'on n'y va pas.
fn asleep(id: &str, k: Kept) -> Tab {
    Tab { name: k.name, title: k.title, device: k.device, identity: k.identity, ..Tab::new(id, &k.url) }
}

/// Une identité supprimée emporte ses onglets, où qu'elle l'ait été : l'annonce
/// vient du service, les onglets sont ici.
fn follow(app: &AppHandle) {
    use tauri::Listener;
    static ON: std::sync::Once = std::sync::Once::new();
    let app = app.clone();
    ON.call_once(move || {
        // Un profil temporaire ne s'efface pas sous un onglet ouvert.
        let keep = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(5 * 60));
            let open: Vec<(String, String)> = held(&registry())
                .values()
                .flat_map(|t| t.list.iter().map(|x| (t.project.clone(), x.identity.clone())).collect::<Vec<_>>())
                .filter(|(_, i)| !i.is_empty())
                .collect();
            for (project, id) in open {
                identity::touch(&keep, &project, &id);
            }
        });
        let me = app.clone();
        app.listen_any(identity::CHANGED, move |_| {
            // Hors du fil de l'interface : fermer un onglet peut en réveiller un.
            let app = me.clone();
            std::thread::spawn(move || {
                let open: Vec<(String, String)> =
                    held(&registry()).iter().map(|(l, t)| (l.clone(), t.project.clone())).collect();
                for (label, project) in open {
                    let Ok(all) = identity::list(&app, &project) else { continue };
                    let known = |id: &str| all.iter().any(|i| i.id == id);
                    if let Some(t) = held(&registry()).get_mut(&label) {
                        t.closed.retain(|(_, k)| known(&k.identity));
                    }
                    for tab in snapshot(&label).0.iter().filter(|t| !known(&t.identity)) {
                        let _ = close(&app, &label, &tab.id);
                    }
                    // `close` les a rangés parmi les onglets à rouvrir.
                    if let Some(t) = held(&registry()).get_mut(&label) {
                        t.closed.retain(|(_, k)| known(&k.identity));
                    }
                }
            });
        });
    });
}

// ------------------------------------------------------------------- tabs

/// Le rang de l'onglet affiché, pour une interface qui vient de s'ouvrir.
#[tauri::command]
pub fn preview_active(label: String) -> usize {
    snapshot(&label).1
}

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
    identity: Option<String>,
) -> Result<String, String> {
    let identity = identity.unwrap_or_default();
    identity::by_id(&app, &project_id, &identity)?;
    // An empty address isn't an error: it's the request for a fresh tab.
    // Opening on the home screen rather than copying the current page is what
    // makes “one more tab” different from “the same thing twice” — nobody opens
    // a tab to re-read what they already have in front of them.
    if url.trim().is_empty() {
        return open_home(&app, &label, &project_id, &identity);
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("address refused: {url}"));
    }
    spawn_tab(&app, &label, &url, &project_id, &identity)
}

/// Passe un onglet dans une autre identité (`beside` faux), ou ouvre la même page
/// à côté dans cette identité.
///
/// Une page ne change pas de dossier de navigateur : la sienne se ferme, une
/// autre s'ouvre à la même place, à la même adresse. Ce qui y était saisi est
/// perdu, comme à un rechargement.
#[tauri::command]
pub async fn preview_tab_identity(app: AppHandle, label: String, id: String, identity: String, beside: bool) -> Result<(), String> {
    let (project, tab) = tab_of(&label, &id).ok_or("onglet inconnu")?;
    identity::by_id(&app, &project, &identity)?;
    if !beside && tab.identity == identity {
        return Ok(());
    }
    if tab.home && !beside {
        change(&app, &label, &id, |t| t.identity = identity);
        return Ok(());
    }
    let next = {
        let mut reg = held(&registry());
        let tabs = reg.get_mut(&label).ok_or("fenêtre fermée")?;
        let at = tabs.list.iter().position(|t| t.id == id).ok_or("onglet inconnu")?;
        tabs.next += 1;
        let next = format!("{label}-tab{}", tabs.next);
        // Endormi : `select` le réveille, dans sa nouvelle identité.
        let new = Tab { home: tab.home, ..asleep(&next, Kept { identity, title: String::new(), ..keep(&tab) }) };
        if beside {
            tabs.list.insert(at + 1, new);
        } else {
            tabs.list[at] = new;
        }
        next
    };
    if !beside {
        if let Some(wv) = app.get_webview(&id) {
            let _ = wv.close();
        }
    }
    select(&app, &label, &next)
}

/// `async` : l'onglet dort peut-être, et le réveiller crée une webview.
#[tauri::command]
pub async fn preview_tab_select(app: AppHandle, label: String, id: String) -> Result<(), String> {
    select(&app, &label, &id)
}

fn select(app: &AppHandle, label: &str, id: &str) -> Result<(), String> {
    let armed = {
        let mut reg = held(&registry());
        let tabs = reg
            .get_mut(label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        tabs.active = tabs
            .list
            .iter()
            .position(|t| t.id == id)
            .ok_or("onglet inconnu")?;
        tabs.armed
    };
    let woken = wake(app, label);
    relayout(app, label);
    announce(app, label);
    in_active(app, label, &format!("window.__betterVibesArm({armed})"));
    woken
}

#[tauri::command]
pub async fn preview_tab_close(app: AppHandle, label: String, id: String) -> Result<(), String> {
    close(&app, &label, &id)
}

fn close(app: &AppHandle, label: &str, id: &str) -> Result<(), String> {
    let emptied = {
        let mut reg = held(&registry());
        let tabs = reg
            .get_mut(label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        let Some(n) = tabs.list.iter().position(|t| t.id == id) else {
            return Ok(());
        };
        let gone = tabs.list.remove(n);
        if !gone.home {
            tabs.closed.push((n, keep(&gone)));
            if tabs.closed.len() > KEPT {
                tabs.closed.remove(0);
            }
        }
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
        // Fermés un par un, exprès : ils n'ont pas à revenir.
        remember(app, label);
        if let Some(w) = app.get_window(label) {
            let _ = w.close();
        }
        return Ok(());
    }

    if let Some(wv) = app.get_webview(id) {
        let _ = wv.close();
    }
    // Le voisin qui prend la place dort peut-être.
    let woken = wake(app, label);
    relayout(app, label);
    announce(app, label);
    woken
}

/// Rouvre le dernier onglet fermé, à sa place.
fn reopen(app: &AppHandle, label: &str) -> Result<(), String> {
    let id = {
        let mut reg = held(&registry());
        let Some(tabs) = reg.get_mut(label) else { return Ok(()) };
        let Some((at, k)) = tabs.closed.pop() else { return Ok(()) };
        tabs.next += 1;
        let id = format!("{label}-tab{}", tabs.next);
        let at = at.min(tabs.list.len());
        tabs.list.insert(at, asleep(&id, k));
        id
    };
    select(app, label, &id)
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
    let (list, active) = snapshot(&label);
    if let (Some(tab), Ok(wv)) = (list.get(active), active_of(&app, &label)) {
        place(&label, tab, &wv, x, y, width, height);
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
    let target: tauri::Url = url
        .parse()
        .map_err(|e| format!("adresse illisible : {e}"))?;
    let asleep = {
        let mut reg = held(&registry());
        let tabs = reg
            .get_mut(&label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        let active = tabs.active;
        let tab = tabs.list.get_mut(active).ok_or("aucun onglet")?;
        if !tab.awake {
            tab.home = false;
            tab.url = url.clone();
        }
        !tab.awake
    };

    if asleep {
        let woken = wake(&app, &label);
        relayout(&app, &label);
        announce(&app, &label);
        return woken;
    }

    born(&app, &label)?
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
    if on && !cdp::available() {
        return Err("l'annotation vocale ne marche que sous Windows pour l'instant".into());
    }
    if let Some(t) = held(&registry()).get_mut(&label) {
        t.armed = on;
    }
    in_active(&app, &label, &format!("window.__betterVibesArm({on})"));
    Ok(())
}

/// The microphone level, pushed into the page while recording. That's what
/// makes a mute microphone visible — an indicator spinning alone proves
/// nothing.
#[tauri::command]
pub fn preview_level(app: AppHandle, label: String, level: f64) -> Result<(), String> {
    in_active(&app, &label, &format!("window.__betterVibesLevel({level:.3})"));
    Ok(())
}

#[tauri::command]
pub fn preview_pins(
    app: AppHandle,
    label: String,
    pins: String,
    visible: bool,
) -> Result<(), String> {
    in_active(&app, &label, &format!("window.__betterVibesPins({pins},{visible})"));
    Ok(())
}

#[tauri::command]
pub fn preview_reveal(app: AppHandle, label: String, selector: String) -> Result<(), String> {
    let arg = serde_json::to_string(&selector).unwrap_or_else(|_| "\"\"".into());
    in_active(&app, &label, &format!("window.__betterVibesReveal({arg})"));
    Ok(())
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

    // La place de la page, sa réduction (un téléphone trop haut) et son zoom.
    let (list, active) = snapshot(&label);
    let tab = list.get(active).ok_or("aucun onglet")?;
    let (left, top, shrink) = tab.spot;
    let px = shrink * tab.zoom;

    let sx = origin.x as f64 + (left + x * px) * scale;
    let sy = origin.y as f64 + (top + y * px) * scale;
    let sw = width * px * scale;
    let sh = height * px * scale;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn les_raccourcis_de_partout() {
        assert_eq!(shortcut(0x54, true, false, false).as_deref(), Some("new"));
        assert_eq!(shortcut(0x54, true, true, false).as_deref(), Some("reopen"));
        assert_eq!(shortcut(0x09, true, true, false).as_deref(), Some("previous"));
        assert_eq!(shortcut(0x33, true, false, false).as_deref(), Some("tab:3"));
        assert_eq!(shortcut(0x54, false, false, false), None, "une lettre reste une lettre");
        assert_eq!(shortcut(0x33, true, false, true), None, "AltGr aussi");
        assert_eq!(shortcut(0x52, true, false, false), None, "recharger est au navigateur");
    }

    #[test]
    fn le_zoom_a_des_crans() {
        assert_eq!((zoomed(1.0, true), zoomed(1.0, false)), (1.1, 0.9));
        assert_eq!((zoomed(5.0, true), zoomed(0.25, false)), (5.0, 0.25));
    }

    #[test]
    fn un_telephone_tient_dans_la_fenetre() {
        let d = device::find("iphone");
        assert_eq!(fit(None, 0.0, 78.0, 1000.0, 700.0), (0.0, 78.0, 1000.0, 700.0, 1.0));
        let (x, y, w, h, s) = fit(d.as_ref(), 0.0, 78.0, 1000.0, 422.0);
        assert_eq!((w, h, s), (195.0, 422.0, 0.5));
        assert_eq!((x, y), (402.0, 78.0));
        assert_eq!(fit(d.as_ref(), 0.0, 0.0, 1000.0, 2000.0).4, 1.0, "jamais agrandi");
    }

    #[test]
    fn chaque_identite_a_son_dossier() {
        assert_eq!(folder("ab-12", ""), "ab12", "celle par défaut garde le dossier d'avant");
        assert_eq!(folder("ab-12", "f0"), "ab12-f0");
        assert_ne!(folder("ab", "12"), folder("ab1", "2"));
    }

    #[test]
    fn on_garde_les_pages_pas_les_accueils() {
        let tab = |id: &str, url: &str| Tab::new(id, url);
        let tabs = Tabs { list: vec![tab("a", ""), tab("b", "http://x/1"), tab("c", "http://x/2")], active: 2, ..Default::default() };
        let s = session_of(&tabs);
        assert_eq!(s.tabs.iter().map(|k| k.url.as_str()).collect::<Vec<_>>(), ["http://x/1", "http://x/2"]);
        assert_eq!(s.active, 1);
    }
}
