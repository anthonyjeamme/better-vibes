//! L'aperçu : un **navigateur du projet**, pas une iframe.
//!
//! Ce n'est pas un navigateur de confort : c'est le harnais de validation
//! (charte §7). Une iframe ne pouvait pas le porter — toute page qui envoie
//! `X-Frame-Options` refuse de s'y charger. Et un aperçu qui n'affiche que les
//! pages consentant à être encadrées n'est pas un aperçu.
//!
//! La fenêtre porte donc **notre webview en plein cadre**, et par-dessus, dans
//! la zone de contenu, **une webview par onglet** — dont une seule est visible.
//!
//! Pourquoi des onglets : parce que tous appartiennent au projet. C'est la
//! différence entre une fenêtre d'aperçu et un poste de travail — on ne mélange
//! plus le staging du client avec quarante pages sans rapport.
//!
//! Deux contreparties assumées :
//!   - une webview native ne suit pas le flux CSS. C'est notre interface qui
//!     mesure le trou et **dit** ses dimensions, à chaque redimensionnement ;
//!   - un onglet inactif reste **vivant**. C'est tout l'intérêt d'un onglet — on
//!     y revient et le formulaire est encore rempli — et ça se paie en mémoire.
//!
//! La page ne peut pas nous parler par IPC : Tauri l'interdit aux origines
//! distantes, et c'est très bien. Le script injecté passe par le serveur HTTP
//! local, ce qui a un effet secondaire heureux — le même script marchera dans
//! une extension de navigateur, où l'IPC n'existera pas non plus.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use tauri::{
    webview::WebviewBuilder, window::WindowBuilder, AppHandle, Emitter, LogicalPosition,
    LogicalSize, Manager, WebviewUrl,
};

/// Fond de fenêtre = `--surface-0`. Sans ça, WebView2 peint du blanc avant le
/// premier rendu.
const BG: tauri::window::Color = tauri::window::Color(14, 14, 14, 255);

/// Hauteur présumée de notre chrome au premier rendu. L'interface corrige dès
/// qu'elle a mesuré — ce n'est qu'un point de départ pour éviter un saut.
const CHROME_H: f64 = 78.0;

const ANNOTATE: &str = include_str!("../scripts/annotate.js");

pub fn chrome_label(label: &str) -> String {
    format!("{label}-chrome")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tab {
    /// L'étiquette de sa webview. Sert d'identité — elle ne se réutilise jamais.
    pub id: String,
    pub url: String,
    /// Le `<title>` de la page, remonté par le script injecté. Seule la page le
    /// connaît.
    pub title: String,
    /// Le nom donné à **cet onglet-ci**, et qui meurt avec lui.
    ///
    /// Volontairement volatile, et volontairement distinct du nom d'un favori.
    /// Deux onglets peuvent tenir la même page pour éprouver deux choses — un
    /// panier vide et un panier plein — et c'est justement là qu'on a besoin de
    /// les distinguer du regard. Un nom rangé sur l'adresse leur donnerait à
    /// tous les deux le même, ce qui est l'inverse du service rendu.
    ///
    /// Il n'est écrit nulle part : ce qui ne survit pas à l'onglet n'a rien à
    /// faire dans le projet.
    pub name: String,
    /// Onglet neuf : **il n'a pas de webview**.
    ///
    /// C'est ce qui permet à notre accueil de s'afficher sans rien de plus :
    /// notre chrome occupe déjà toute la fenêtre, les pages sont posées
    /// par-dessus. Pas de page posée, et le trou qu'on réservait à la page
    /// devient une surface à nous. Un onglet d'accueil se matérialise à la
    /// première adresse qu'on lui donne — il ne reste jamais un cas à part.
    pub home: bool,
}

#[derive(Default)]
struct Tabs {
    list: Vec<Tab>,
    active: usize,
    next: usize,
    /// Une fenêtre d'aperçu appartient à un projet et à un seul. Le retenir ici
    /// évite de le redemander à l'interface au moment de matérialiser un
    /// accueil, alors qu'il n'a pas changé depuis l'ouverture.
    project: String,
}

fn registry() -> &'static Mutex<HashMap<String, Tabs>> {
    static T: OnceLock<Mutex<HashMap<String, Tabs>>> = OnceLock::new();
    T.get_or_init(Default::default)
}

/// Les marges entre le bord de la fenêtre et la page, en points logiques.
///
/// On garde les **marges**, pas le rectangle : elles ne dépendent pas de la
/// taille de la fenêtre. Redimensionner devient un simple calcul, sans attendre
/// que l'interface ait mesuré et répondu — sinon la page traîne d'un
/// aller-retour derrière le curseur pendant tout le glissement.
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

/// L'onglet visible d'une fenêtre.
fn active_of(app: &AppHandle, label: &str) -> Result<tauri::webview::Webview, String> {
    let id = {
        let reg = registry().lock().unwrap();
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
    let reg = registry().lock().unwrap();
    match reg.get(label) {
        Some(t) => (t.list.clone(), t.active),
        None => (Vec::new(), 0),
    }
}

/// La liste a changé : l'interface la redessine.
fn announce(app: &AppHandle, label: &str) {
    let (list, active) = snapshot(label);
    let _ = app.emit_to(
        chrome_label(label).as_str(),
        "preview://tabs",
        serde_json::json!({ "tabs": list, "active": active }),
    );
}

/// Recale chrome et onglets sur la taille courante de la fenêtre.
///
/// **Un enfant ajouté par `add_child` garde les dimensions qu'on lui a
/// données.** Il ne suit pas la fenêtre : sans ce recalage, agrandir laissait
/// notre chrome à sa taille d'origine, donc son DOM ne recevait jamais de
/// `resize`, donc plus rien ne bougeait.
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

    let i = insets()
        .lock()
        .unwrap()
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
            // Masqué, pas détruit : on y revient et la page est intacte.
            let _ = wv.hide();
        }
    }
}

/// Encodage minimal suffisant pour un paramètre de requête.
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

/// Ouvre un onglet **vide** — notre accueil — et le rend actif.
///
/// Rien à construire : un onglet sans webview *est* l'accueil. Tout ce qui suit
/// (mise en page, sélection, fermeture) le traite comme les autres.
fn open_home(app: &AppHandle, label: &str, project_id: &str) -> Result<String, String> {
    let id = {
        let mut reg = registry().lock().unwrap();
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

/// Pose la webview d'un onglet et la branche sur la fenêtre.
///
/// Partagé par l'ouverture directe et par la matérialisation d'un accueil : les
/// deux doivent produire exactement le même onglet, script injecté compris.
/// Écrire ça deux fois, c'est se garantir qu'un jour l'un des deux n'aura plus
/// l'annotation.
fn attach(app: &AppHandle, label: &str, id: &str, url: &str, project_id: &str) -> Result<(), String> {
    let window = app
        .get_window(label)
        .ok_or_else(|| format!("no window {label}"))?;

    let endpoint = {
        let mcp = app.state::<crate::mcp::McpServer>();
        format!("http://127.0.0.1:{}/annotate", mcp.port)
    };
    let script = ANNOTATE
        .replace("__BV_ENDPOINT__", &endpoint)
        .replace("__BV_PROJECT__", project_id)
        .replace("__BV_TAB__", &id);

    let target = url
        .parse()
        .map_err(|e| format!("adresse illisible : {e}"))?;

    // La barre d'adresse suit la page, pas l'inverse : c'est la page qui dit où
    // elle est allée, y compris quand c'est un lien qui l'a menée.
    let notify = app.clone();
    let win = label.to_string();
    let me = id.to_string();

    let (w, h) = logical_size(&window);
    let mut builder = WebviewBuilder::new(id, WebviewUrl::External(target))
                .initialization_script(&script)
                .on_navigation(move |u| {
                    let mut reg = registry().lock().unwrap();
                    if let Some(tabs) = reg.get_mut(&win) {
                        if let Some(t) = tabs.list.iter_mut().find(|t| t.id == me) {
                            t.url = u.to_string();
                        }
                    }
                    drop(reg);
                    announce(&notify, &win);
                    true
                });

    // **Un pot de cookies par projet.**
    //
    // Sans ça il n'y en a qu'un pour toute l'application, et deux projets
    // servis sur le même port — `localhost:3000` est la norme, pas
    // l'exception — partagent leurs sessions. On se connecte en admin sur le
    // staging de l'un, on ouvre l'autre, et on y est « déjà connecté ». Rien ne
    // casse, rien ne le dit : le pire genre de piège (charte §7).
    //
    // Tauri indexe ses contextes web par ce chemin : les onglets d'un même
    // projet le partagent, ceux d'un autre projet en ont un neuf. Le prix est
    // un arbre de processus navigateur par projet ouvert, ce qui va avec le
    // principe d'une fenêtre par projet.
    //
    // Ces dossiers ne sont jamais nettoyés — ils tiennent aussi le cache, qui
    // n'est pas petit. À surveiller le jour où l'on aura vingt projets.
    if let Ok(dir) = app.path().app_local_data_dir() {
        builder = builder.data_directory(dir.join("browser").join(slug(project_id)));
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

/// Un identifiant de projet réduit à ce qui fait un nom de dossier ou
/// d'étiquette de fenêtre. Le même des deux côtés, pour qu'on puisse relier une
/// fenêtre à son pot de cookies en les regardant.
fn slug(project_id: &str) -> String {
    project_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

/// Ouvre un onglet dans une fenêtre existante et le rend actif.
fn spawn_tab(app: &AppHandle, label: &str, url: &str, project_id: &str) -> Result<String, String> {
    let id = {
        let mut reg = registry().lock().unwrap();
        let tabs = reg.entry(label.to_string()).or_default();
        if tabs.project.is_empty() {
            tabs.project = project_id.to_string();
        }
        tabs.next += 1;
        format!("{label}-tab{}", tabs.next)
    };

    attach(app, label, &id, url, project_id)?;

    {
        let mut reg = registry().lock().unwrap();
        let tabs = reg.entry(label.to_string()).or_default();
        tabs.list.push(Tab {
            id: id.clone(),
            url: url.to_string(),
            title: String::new(),
            name: String::new(),
            home: false,
        });
        tabs.active = tabs.list.len() - 1;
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
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("address refused: {url}"));
    }

    // Une fenêtre d'aperçu **par projet**, pas par adresse : c'est ce qui donne
    // un navigateur du projet plutôt qu'une fenêtre de plus à chaque page.
    let label = format!("preview-{}", slug(&project_id));

    if let Some(w) = app.get_window(&label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        // Fenêtre déjà là : l'adresse demandée devient un onglet de plus.
        spawn_tab(&app, &label, &url, &project_id)?;
        return Ok(());
    }

    let chrome_page = format!(
        "index.html?preview={}&title={}&project={}",
        q(&url),
        q(&title),
        q(&project_id)
    );

    let window = WindowBuilder::new(&app, &label)
        .title(format!("{title} — preview"))
        .inner_size(1180.0, 860.0)
        .min_inner_size(520.0, 360.0)
        .decorations(false)
        .background_color(BG)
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

    // Les enfants ne suivent pas la fenêtre : on les recale nous-mêmes.
    let watcher = app.clone();
    let watched = label.clone();
    window.on_window_event(move |event| {
        if matches!(
            event,
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }
        ) {
            relayout(&watcher, &watched);
        }
        if let tauri::WindowEvent::Destroyed = event {
            insets().lock().unwrap().remove(&watched);
            registry().lock().unwrap().remove(&watched);
        }
    });

    spawn_tab(&app, &label, &url, &project_id)?;
    Ok(())
}

// ---------------------------------------------------------------- onglets

#[tauri::command]
pub fn preview_tabs(label: String) -> Vec<Tab> {
    snapshot(&label).0
}

/// **`async` obligatoire.** Créer une webview depuis une commande synchrone
/// bloque le fil principal sous Windows : la fenêtre naît blanche et gelée, ou
/// rien ne se passe du tout. On l'a déjà payé une fois.
#[tauri::command]
pub async fn preview_tab_open(
    app: AppHandle,
    label: String,
    url: String,
    project_id: String,
) -> Result<String, String> {
    // Une adresse vide n'est pas une erreur : c'est la demande d'un onglet
    // neuf. Ouvrir sur l'accueil plutôt que de recopier la page courante est ce
    // qui distingue « un onglet de plus » de « la même chose en double » —
    // personne n'ouvre un onglet pour relire ce qu'il a déjà sous les yeux.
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
        let mut reg = registry().lock().unwrap();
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
        let mut reg = registry().lock().unwrap();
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

    // Le dernier onglet emporte la fenêtre, comme dans un navigateur. Le geste
    // n'a rien d'ambigu : fermer la dernière page, c'est avoir fini de
    // regarder. Refuser la fermeture, comme on le faisait, laissait une fenêtre
    // qu'on ne pouvait plus vider et dont on ne comprenait pas la résistance.
    //
    // Fermer la fenêtre emporte ses webviews : rien à fermer une par une, et
    // `Destroyed` vide le registre au passage.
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

/// Réordonne les onglets.
///
/// L'ordre vit ici avec le reste : le glissement dans l'interface n'est qu'un
/// geste, la liste reste la seule vérité.
#[tauri::command]
pub fn preview_tab_move(app: AppHandle, label: String, id: String, to: usize) -> Result<(), String> {
    {
        let mut reg = registry().lock().unwrap();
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

        // L'actif est suivi par son identité, pas par son rang : déplacer un
        // onglet ne doit jamais en activer un autre.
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

/// Le nom qu'on donne à un onglet. Vide = on le rend à ce que la page dit.
///
/// Il ne va nulle part sur le disque : c'est **cet onglet-ci** qu'on nomme, et
/// il n'existera plus demain. Nommer un lieu durablement, c'est renommer un
/// favori — l'autre geste, l'autre objet.
#[tauri::command]
pub fn preview_tab_rename(app: AppHandle, label: String, id: String, name: String) {
    {
        let mut reg = registry().lock().unwrap();
        if let Some(tabs) = reg.get_mut(&label) {
            if let Some(t) = tabs.list.iter_mut().find(|t| t.id == id) {
                t.name = name.trim().to_string();
            }
        }
    }
    announce(&app, &label);
}

/// Le titre, remonté par la page : elle seule connaît son `<title>`.
#[tauri::command]
pub fn preview_tab_title(app: AppHandle, label: String, id: String, title: String) {
    {
        let mut reg = registry().lock().unwrap();
        if let Some(tabs) = reg.get_mut(&label) {
            if let Some(t) = tabs.list.iter_mut().find(|t| t.id == id) {
                t.title = title;
            }
        }
    }
    announce(&app, &label);
}

// ------------------------------------------------------------- l'onglet actif

/// L'interface a mesuré le trou : on y met la page, et on retient les marges
/// pour refaire le calcul seuls au prochain redimensionnement.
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
            insets().lock().unwrap().insert(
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
    // Un accueil n'a pas de page à placer, et ce n'est pas une anomalie : on
    // retient quand même les marges, elles serviront à la première adresse.
    if let Ok(wv) = active_of(&app, &label) {
        set_rect(&wv, x, y, width, height);
    }
    Ok(())
}

/// Emmène l'onglet actif à cette adresse.
///
/// **`async` obligatoire** depuis qu'un accueil peut avoir à se matérialiser :
/// cela crée une webview, et le faire depuis une commande synchrone gèle le fil
/// principal sous Windows (voir `preview_tab_open`).
#[tauri::command]
pub async fn preview_navigate(app: AppHandle, label: String, url: String) -> Result<(), String> {
    // Un accueil n'a pas de page à emmener : il en prend une. Après quoi c'est
    // un onglet comme les autres, au même rang, avec la même identité — on ne
    // le voit pas se fermer et se rouvrir.
    let materialize = {
        let reg = registry().lock().unwrap();
        let tabs = reg
            .get(&label)
            .ok_or_else(|| format!("no preview named {label}"))?;
        let tab = tabs.list.get(tabs.active).ok_or("aucun onglet")?;
        tab.home.then(|| (tab.id.clone(), tabs.project.clone()))
    };

    if let Some((id, project)) = materialize {
        attach(&app, &label, &id, &url, &project)?;
        {
            let mut reg = registry().lock().unwrap();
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

/// Donne le clavier à la page.
///
/// Les webviews sont des surfaces distinctes : cliquer un bouton de notre barre
/// laisse le clavier chez nous, donc `Alt` n'arrivait jamais dans la page.
#[tauri::command]
pub fn preview_focus(app: AppHandle, label: String) -> Result<(), String> {
    active_of(&app, &label)?.set_focus().map_err(|e| e.to_string())
}

/// Arme ou désarme la couche d'annotation. Tant que c'est éteint, `Alt` reste
/// la touche du navigateur : on ne confisque pas un raccourci sans qu'on l'ait
/// demandé.
#[tauri::command]
pub fn preview_annotate(app: AppHandle, label: String, on: bool) -> Result<(), String> {
    active_of(&app, &label)?
        .eval(&format!(
            "window.__betterVibesArm && window.__betterVibesArm({on})"
        ))
        .map_err(|e| e.to_string())
}

/// Le niveau du micro, poussé dans la page pendant l'enregistrement. C'est ce
/// qui rend un micro muet visible — un témoin qui tourne seul ne prouve rien.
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

/// Photographie l'élément désigné, tel qu'il est à l'instant du geste.
///
/// Le rectangle arrive en pixels CSS relatifs à la page. Le traduire en
/// coordonnées d'écran demande trois additions, et c'est là qu'est le travail :
/// position de la fenêtre, marges de notre chrome, facteur d'échelle.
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
    let root = store
        .lock()
        .unwrap()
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

    let i = insets()
        .lock()
        .unwrap()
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

    // Un horodatage lisible fait un nom de fichier lisible : on retrouve la
    // capture dans le dossier sans passer par l'application.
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
