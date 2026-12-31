//! Le lien : deux programmes, un service et ses clients.
//!
//! **Ce qui change.** Jusqu'ici tout vivait dans un seul processus : le moteur
//! (agents, git, services, serveur MCP), le pont vers l'extérieur, et les
//! fenêtres. Fermer l'application arrêtait le travail ; une fenêtre qui gèle
//! gelait le moteur avec elle. Le même exécutable tourne maintenant sous deux
//! rôles :
//!
//! - **le service** (`--service`) : le moteur, et la fenêtre jamais montrée
//!   qui porte le pont (`service.rs`). Aucune fenêtre visible, jamais ;
//! - **le client** (lancement normal) : les fenêtres qu'on voit, et rien du
//!   moteur. Il lance le service s'il ne tourne pas, puis lui parle.
//!
//! Un mini PC qui sert une organisation, c'est le service sans client.
//!
//! **Comment ils se parlent.** Sans passer par internet : deux ports sur
//! `127.0.0.1`, tirés par le système. L'un répond aux appels — chaque commande
//! du moteur qu'une fenêtre invoque part telle quelle, nom et arguments, et le
//! service l'exécute comme si sa propre fenêtre l'avait demandée. L'autre
//! porte les événements, dans les deux sens, une ligne par événement.
//!
//! **Qui a le droit.** Un jeton tiré au lancement du service, écrit avec les
//! ports dans `service.json`, dans le dossier de réglages de la personne : qui
//! peut lire ce fichier est cette personne, sur cette machine. Sans le jeton,
//! les deux ports répondent non. Rien n'écoute ailleurs que sur la boucle
//! locale.
//!
//! **Rien à réécrire, et c'est voulu.** Le client ne connaît pas les commandes
//! du moteur : son répartiteur transmet tout ce qui n'est pas à lui (`LOCAL`).
//! Le service ne sait pas qu'on lui parle de loin : la commande entre par la
//! porte qu'emprunte sa propre fenêtre. Une commande ajoutée demain passe sans
//! qu'on y pense — sauf si elle touche une fenêtre, et alors elle va dans
//! `LOCAL`.
//!
//! **Si le service manque**, le client redevient ce que l'application était :
//! un seul processus qui fait tout (`Role::Mono`). On perd la séparation, pas
//! l'outil.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{AppHandle, Emitter, Listener, Manager};

use crate::held::held;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    /// Un seul processus fait tout : le développement, et le repli.
    Mono,
    Service,
    Client,
}

static ROLE: OnceLock<Mutex<Role>> = OnceLock::new();

pub fn role() -> Role {
    *held(ROLE.get_or_init(|| Mutex::new(Role::Mono)))
}

pub fn set_role(r: Role) {
    *held(ROLE.get_or_init(|| Mutex::new(Role::Mono))) = r;
}

/// Le moteur tourne-t-il dans ce processus ?
pub fn engine_here() -> bool {
    role() != Role::Client
}

/// `off` : un seul processus, comme avant. Le réglage de secours.
pub const SPLIT: &str = "serviceSplit";

/// Ce que la ligne de commande demande. `--background` est l'ancien nom de
/// `--service` : c'est ce que les démarrages avec la session déjà inscrits
/// passent encore.
pub fn wants_service(args: impl Iterator<Item = String>) -> bool {
    args.into_iter()
        .any(|a| a == "--service" || a == "--background")
}

/// **Les événements qui traversent.** Une liste, parce que Tauri n'écoute que
/// des noms qu'on lui donne. Ce qui n'y est pas reste dans le processus qui
/// l'émet — c'est le cas de ce qui ne concerne que des fenêtres
/// (`preview://tabs`).
///
/// Un événement ajouté au moteur et oublié ici ne casse rien en un seul
/// processus, et n'arrive jamais aux fenêtres en deux : `events_listed`, dans
/// les tests, relit le code pour l'empêcher.
pub const EVENTS: &[&str] = &[
    "agent://ask",
    "agent://ask-done",
    "agent://auto-confirmed",
    "agent://closed",
    "agent://config",
    "agent://elicitation",
    "agent://elicitation-done",
    "agent://event",
    "agent://switched",
    "agent://permission",
    "agent://permission-done",
    "agent://redirect",
    "agent://said",
    "agent://turn-end",
    "agent://turn-start",
    "chain://act",
    "chain://gone",
    "chain://view",
    "chantiers://changed",
    "conversations://changed",
    "deploys://ended",
    "deploys://watch",
    "forks://spawned",
    "git://push-progress",
    "identities://changed",
    "notes://changed",
    "org://send",
    "process://act",
    "process://changed",
    "remote://sync",
    "runs://ended",
    "runs://started",
    "service://changed",
    "service://ended",
    "session://hello",
    "session://is",
    "session://out",
    "session://set",
    "settings://tools",
    "slack://reply",
    "tasks://changed",
    "tasks://start",
];

/// **Les commandes qui restent au client.** Tout ce qui touche une fenêtre,
/// une webview ou un dialogue natif : elles n'ont de sens que là où il y a un
/// écran. Tout le reste part au service.
pub const LOCAL: &[&str] = &[
    // Les fenêtres.
    "open_project",
    "release_project",
    "open_project_in_new_window",
    "new_window",
    "report_boot_error",
    // Ce que ce processus sait de lui-même.
    "link_role",
    "link_before_install",
    // L'aperçu : une fenêtre à plusieurs webviews.
    "open_preview",
    "browser_test",
    "preview_tabs",
    "preview_tab_open",
    "preview_tab_select",
    "preview_tab_close",
    "preview_tab_rename",
    "preview_tab_move",
    "preview_tab_identity",
    "preview_bounds",
    "preview_navigate",
    "preview_active",
    "preview_do",
    "preview_device",
    "preview_annotate",
    "preview_focus",
    "preview_reveal",
    "preview_pins",
    "preview_shot",
    "preview_level",
    // Les dialogues natifs et ce qui s'ouvre sur l'écran de la personne.
    "pick_project",
    "pick_files",
    "avatar_pick",
    "project_pick_icon",
    "reveal_in_explorer",
    "reveal_file",
    "open_file",
    "open_external",
    "about",
];

/// Celles d'ici qui lisent le registre des projets. Il est écrit par le
/// service : avant elles, le client relit sa copie sur le disque. Pas avant
/// les autres — `preview_bounds` passe à chaque image d'un redimensionnement.
const READS_REGISTRY: &[&str] = &[
    "open_project",
    "open_project_in_new_window",
    "open_preview",
    "browser_test",
    "preview_tab_open",
    "preview_shot",
    "pick_files",
    "project_pick_icon",
    "reveal_in_explorer",
    "reveal_file",
    "open_file",
];

fn local(cmd: &str) -> bool {
    // Les greffons (`plugin:window|…`, `plugin:event|…`) ne passent jamais par
    // notre répartiteur ; par prudence, on ne les transmettrait pas non plus.
    cmd.starts_with("plugin:") || LOCAL.contains(&cmd)
}

// ─── La carte : où joindre le service ────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone)]
struct Card {
    port: u16,
    events: u16,
    token: String,
    pid: u32,
    version: String,
}

fn card_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("service.json"))
}

fn read_card(app: &AppHandle) -> Option<Card> {
    serde_json::from_str(&std::fs::read_to_string(card_path(app)?).ok()?).ok()
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("le générateur d'aléa du système est indisponible");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        // Un refus de commande est une réponse, pas une panne du transport.
        .http_status_as_error(false)
        .build()
        .into()
}

// ─── Les ratés passagers : on réessaie avant de renoncer ─────────────────────

/// Essaie, et réessaie après chaque attente de `waits` (en millisecondes) tant
/// que l'erreur est passagère. Rend la dernière erreur si tout a échoué.
pub fn retrying<T, E>(
    waits: &[u64],
    mut attempt: impl FnMut() -> Result<T, E>,
    transient: impl Fn(&E) -> bool,
) -> Result<T, E> {
    let mut waits = waits.iter();
    loop {
        match attempt() {
            Ok(v) => return Ok(v),
            Err(e) if transient(&e) => match waits.next() {
                Some(ms) => std::thread::sleep(Duration::from_millis(*ms)),
                None => return Err(e),
            },
            Err(e) => return Err(e),
        }
    }
}

/// Un peu moins de trois secondes en tout, en commençant court.
const BIND_WAITS: &[u64] = &[100, 250, 500, 800, 1200];

/// Ouvre un serveur HTTP sur la boucle locale, port tiré par le système.
///
/// Sous Windows, ce tirage peut échouer un instant (erreur 10048, « une seule
/// utilisation de chaque adresse de socket ») quand les ports de passage sont
/// encore tenus par des connexions qui se ferment — juste après un
/// redémarrage ou une mise à jour, typiquement. Ça se libère tout seul : on
/// réessaie avant d'échouer, et l'échec final dit quoi faire.
pub fn bind_http(what: &str) -> Result<tiny_http::Server, String> {
    retrying(BIND_WAITS, || tiny_http::Server::http("127.0.0.1:0"), |_| true).map_err(|e| {
        format!(
            "{what} : aucun port libre sur cette machine après plusieurs essais ({e}). \
             Ferme puis rouvre Better Vibes ; si ça recommence, redémarre le PC."
        )
    })
}

fn bind_tcp(what: &str) -> Result<TcpListener, String> {
    retrying(BIND_WAITS, || TcpListener::bind("127.0.0.1:0"), |_| true).map_err(|e| {
        format!(
            "{what} : aucun port libre sur cette machine après plusieurs essais ({e}). \
             Ferme puis rouvre Better Vibes ; si ça recommence, redémarre le PC."
        )
    })
}

/// Le service n'a pas pu être joint **avant** que la requête parte : port de
/// passage pas encore libéré (10048), service qui redémarre (refus). Rien n'a
/// été exécuté, réessayer ne peut rien faire deux fois — un message envoyé
/// ne part pas en double. Une coupure en cours d'échange, elle, n'est pas
/// réessayée : on ne sait pas si la commande a tourné.
fn unreached(e: &ureq::Error) -> bool {
    use std::io::ErrorKind::*;
    match e {
        ureq::Error::ConnectionFailed => true,
        ureq::Error::Io(io) => matches!(io.kind(), AddrInUse | AddrNotAvailable | ConnectionRefused),
        _ => false,
    }
}

/// Environ une seconde et demie avant de dire que le service ne répond pas.
const CALL_WAITS: &[u64] = &[150, 400, 900];

fn unreachable_message(e: &ureq::Error) -> String {
    // « service injoignable » en tête : c'est ce que les tests et l'interface
    // reconnaissent.
    format!(
        "service injoignable : le service local de Better Vibes ne répond pas ({e}). \
         Réessaie dans quelques secondes ; si ça dure, ferme puis rouvre Better Vibes."
    )
}

/// Un appel du client au service, réessayé tant qu'il n'a pas pu partir.
fn invoke(r: &Remote, cmd: &str, body: &str) -> Result<ureq::http::Response<ureq::Body>, String> {
    retrying(
        CALL_WAITS,
        || {
            r.agent
                .post(format!("http://127.0.0.1:{}/invoke/{cmd}", r.card.port))
                .header("x-bv-token", &r.card.token)
                .header("x-bv-client", &r.id)
                .send(body)
        },
        unreached,
    )
    .map_err(|e| {
        log::warn!("[lien] {cmd} : service injoignable après {} essais : {e}", CALL_WAITS.len() + 1);
        unreachable_message(&e)
    })
}

// ─── Les événements : ce qui est injecté ne repart pas ───────────────────────

/// Un événement reçu de l'autre côté est réémis ici pour les fenêtres de ce
/// processus — et notre propre écoute l'entend. Sans cette marque, il
/// repartirait d'où il vient, à l'infini.
static INJECTED: OnceLock<Mutex<HashMap<(String, String), u32>>> = OnceLock::new();

fn injected() -> &'static Mutex<HashMap<(String, String), u32>> {
    INJECTED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn inject(app: &AppHandle, event: &str, payload: &Value) {
    let key = (event.to_string(), payload.to_string());
    *held(injected()).entry(key.clone()).or_insert(0) += 1;
    if app.emit(event, payload).is_err() {
        take_injected(&key.0, &key.1);
    }
}

fn take_injected(event: &str, payload: &str) -> bool {
    let mut map = held(injected());
    let key = (event.to_string(), payload.to_string());
    match map.get_mut(&key) {
        Some(n) if *n > 1 => {
            *n -= 1;
            true
        }
        Some(_) => {
            map.remove(&key);
            true
        }
        None => false,
    }
}

fn line(event: &str, payload: &str) -> String {
    format!(
        "{{\"e\":{},\"p\":{}}}\n",
        Value::String(event.to_string()),
        if payload.is_empty() { "null" } else { payload }
    )
}

#[derive(Deserialize)]
struct Wire {
    e: String,
    #[serde(default)]
    p: Value,
}

// ─── Côté service ────────────────────────────────────────────────────────────

struct Peer {
    tx: Sender<String>,
}

#[derive(Default)]
struct Hub {
    peers: HashMap<String, Peer>,
    /// (client, fenêtre) → projet montré. Ce que `WindowMap` sait dans un seul
    /// processus, tenu ici pour des fenêtres qui vivent ailleurs.
    holds: HashMap<(String, String), String>,
    /// La dernière fois qu'un client était là : sert à décider de s'arrêter.
    last_seen: Option<Instant>,
    ever: bool,
}

static HUB: OnceLock<Mutex<Hub>> = OnceLock::new();

fn hub() -> &'static Mutex<Hub> {
    HUB.get_or_init(|| Mutex::new(Hub::default()))
}

/// Des clients sont-ils branchés ? Personne : le poste travaille seul.
pub fn clients() -> usize {
    held(hub()).peers.len()
}

/// Un client a-t-il une fenêtre de ce nom qui montre un projet ?
pub fn client_window(label: &str) -> bool {
    held(hub()).holds.keys().any(|(_, l)| l == label)
}

/// Le service s'arrête pour de bon : ses clients n'ont plus rien à montrer, et
/// ne doivent surtout pas le relancer.
pub fn goodbye() {
    broadcast(None, "{\"e\":\"link://bye\"}\n");
    std::thread::sleep(Duration::from_millis(300));
}

/// Une fenêtre d'un client montre-t-elle ce projet ?
pub fn held_by_client(project_id: &str) -> bool {
    held(hub()).holds.values().any(|p| p == project_id)
}

fn broadcast(except: Option<&str>, text: &str) {
    let hub = held(hub());
    for (id, peer) in &hub.peers {
        if Some(id.as_str()) != except {
            let _ = peer.tx.send(text.to_string());
        }
    }
}

/// Exécute une commande comme si la fenêtre de service l'avait invoquée.
fn dispatch(app: &AppHandle, cmd: &str, args: Value) -> Result<String, String> {
    // Un client peut appeler dans la seconde où le service démarre : sa
    // fenêtre n'existe pas encore, ou n'a pas fini de charger sa page. On
    // attend plutôt que de refuser — un refus ici, c'est une fenêtre qui
    // s'ouvre sans ses réglages.
    let mut ready = None;
    for _ in 0..150 {
        if let Some(window) = app.get_webview_window(crate::service::LABEL) {
            let webview: &tauri::Webview = window.as_ref();
            if let Ok(url) = webview.url() {
                if url.scheme() != "about" {
                    ready = Some((window, url));
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let (window, url) = ready.ok_or_else(|| "\"le service n'est pas prêt\"".to_string())?;
    let webview: &tauri::Webview = window.as_ref();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    webview.clone().on_message(
        InvokeRequest {
            cmd: cmd.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url,
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: app.invoke_key().to_string(),
        },
        Box::new(move |_webview, _cmd, response, _callback, _error| {
            let _ = tx.send(response);
        }),
    );
    match rx.recv() {
        Ok(InvokeResponse::Ok(InvokeResponseBody::Json(json))) => Ok(json),
        // Aucune commande du moteur ne rend d'octets bruts ; si une le fait un
        // jour, elle arrive en liste de nombres, comme `Vec<u8>` en JSON.
        Ok(InvokeResponse::Ok(InvokeResponseBody::Raw(bytes))) => {
            Ok(serde_json::to_string(&bytes).unwrap_or_else(|_| "null".into()))
        }
        Ok(InvokeResponse::Err(e)) => Err(e.0.to_string()),
        Err(_) => Err("\"la commande n'a pas répondu\"".to_string()),
    }
}

fn json_response(code: u16, body: String) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    tiny_http::Response::from_string(body)
        .with_status_code(code)
        .with_header(
            tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .expect("en-tête fixe"),
        )
}

fn serve_call(app: &AppHandle, token: &str, mut request: tiny_http::Request) {
    let authorized = request
        .headers()
        .iter()
        .any(|h| h.field.equiv("x-bv-token") && h.value.as_str() == token);
    if !authorized {
        let _ = request.respond(tiny_http::Response::empty(401));
        return;
    }
    let url = request.url().to_string();
    if url == "/ping" {
        let _ = request.respond(json_response(200, "true".into()));
        return;
    }
    if url == "/quit" {
        let _ = request.respond(json_response(200, "true".into()));
        log::warn!("[lien] arrêt demandé par un client");
        app.exit(0);
        return;
    }
    let Some(cmd) = url.strip_prefix("/invoke/") else {
        let _ = request.respond(tiny_http::Response::empty(404));
        return;
    };
    let cmd = cmd.to_string();
    let mut raw = String::new();
    if request.as_reader().read_to_string(&mut raw).is_err() {
        let _ = request.respond(tiny_http::Response::empty(400));
        return;
    }
    let args = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
    let _ = match dispatch(app, &cmd, args) {
        Ok(json) => request.respond(json_response(200, json)),
        // 422 : la commande a répondu non. Ce n'est pas une panne du lien.
        Err(json) => request.respond(json_response(422, json)),
    };
}

#[derive(Deserialize)]
struct Hello {
    token: String,
    client: String,
}

fn serve_events(app: &AppHandle, token: &str, stream: TcpStream, mcp: u16) {
    let Ok(read) = stream.try_clone() else { return };
    let mut reader = BufReader::new(read);
    let mut first = String::new();
    // Qui ne dit rien de valable en dix secondes n'est pas un client.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    if reader.read_line(&mut first).is_err() {
        return;
    }
    let Ok(hello) = serde_json::from_str::<Hello>(&first) else { return };
    if hello.token != token {
        return;
    }
    let _ = stream.set_read_timeout(None);
    let mut out = stream;
    let welcome = serde_json::json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "mcpPort": mcp,
    });
    if out.write_all(format!("{welcome}\n").as_bytes()).is_err() {
        return;
    }

    let (tx, rx) = channel::<String>();
    {
        let mut hub = held(hub());
        hub.peers.insert(hello.client.clone(), Peer { tx: tx.clone() });
        hub.ever = true;
    }
    log::info!("[lien] client branché ({})", clients());

    // L'écriture sur son fil : un client lent ne retient pas les autres.
    std::thread::spawn(move || {
        loop {
            match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(text) => {
                    if out.write_all(text.as_bytes()).is_err() {
                        break;
                    }
                }
                // Un battement : une prise morte se voit à l'écriture.
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if out.write_all(b"{\"e\":\"\"}\n").is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = out.shutdown(std::net::Shutdown::Both);
    });

    let mut buf = String::new();
    loop {
        buf.clear();
        match reader.read_line(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(w) = serde_json::from_str::<Wire>(&buf) else { continue };
        if w.e.is_empty() {
            continue;
        }
        if w.e == "link://holds" {
            // {label, project|null} : ce que les fenêtres de ce client montrent.
            let label = w.p.get("label").and_then(Value::as_str).unwrap_or("").to_string();
            let project = w.p.get("project").and_then(Value::as_str).map(str::to_string);
            let mut hub = held(hub());
            match project {
                Some(p) => hub.holds.insert((hello.client.clone(), label), p),
                None => hub.holds.remove(&(hello.client.clone(), label)),
            };
            continue;
        }
        if !EVENTS.contains(&w.e.as_str()) {
            continue;
        }
        inject(app, &w.e, &w.p);
        broadcast(Some(&hello.client), &buf);
    }

    {
        let mut hub = held(hub());
        hub.peers.remove(&hello.client);
        hub.holds.retain(|(c, _), _| c != &hello.client);
        hub.last_seen = Some(Instant::now());
    }
    drop(tx);
    log::info!("[lien] client parti (reste {})", clients());
}

/// Démarre le service : les deux ports, la carte, l'écoute des événements.
/// `Err` si un autre service tourne déjà — il n'y en a qu'un par personne.
pub fn serve(app: &AppHandle, mcp: u16) -> Result<(), String> {
    if let Some(card) = read_card(app).filter(ping) {
        if card.version == env!("CARGO_PKG_VERSION") {
            return Err(format!("un service tourne déjà (pid {})", card.pid));
        }
        // Une ancienne version, restée là après une mise à jour : on lui
        // demande de s'arrêter et on prend sa place.
        log::warn!("[lien] ancien service {} (pid {}) : on prend la main", card.version, card.pid);
        if !take_over(&card) {
            return Err(format!(
                "l'ancien service {} (pid {}) ne s'arrête pas",
                card.version, card.pid
            ));
        }
    }
    let calls = bind_http("lien")?;
    let port = calls.server_addr().to_ip().ok_or("lien : adresse illisible")?.port();
    let events = bind_tcp("lien")?;
    let events_port = events.local_addr().map_err(|e| e.to_string())?.port();
    let token = new_token();

    let card = Card {
        port,
        events: events_port,
        token: token.clone(),
        pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    };
    let path = card_path(app).ok_or("lien : dossier de réglages introuvable")?;
    crate::fsx::write_atomic(&path, serde_json::to_string(&card).map_err(|e| e.to_string())?)
        .map_err(|e| format!("lien : {e}"))?;
    log::info!("[lien] service à l'écoute (appels {port}, événements {events_port})");

    {
        let app = app.clone();
        let token = token.clone();
        std::thread::spawn(move || {
            for request in calls.incoming_requests() {
                let app = app.clone();
                let token = token.clone();
                std::thread::spawn(move || serve_call(&app, &token, request));
            }
        });
    }
    {
        let app = app.clone();
        std::thread::spawn(move || {
            for stream in events.incoming().flatten() {
                let app = app.clone();
                let token = token.clone();
                std::thread::spawn(move || serve_events(&app, &token, stream, mcp));
            }
        });
    }

    for name in EVENTS {
        let name = name.to_string();
        app.listen_any(name.clone(), move |event| {
            if take_injected(&name, event.payload()) {
                return;
            }
            broadcast(None, &line(&name, event.payload()));
        });
    }

    // Plus aucun client, et le poste n'a pas à rester joignable : on s'arrête,
    // comme l'application s'arrêtait à la dernière fenêtre fermée.
    {
        let app = app.clone();
        if std::env::args().any(|a| a == "--for-client") {
            let mut hub = held(hub());
            hub.ever = true;
            // Le temps, large, que le client qui nous a lancés se branche.
            hub.last_seen = Some(Instant::now() + Duration::from_secs(45));
        }
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(2));
            let (alone, since, ever) = {
                let hub = held(hub());
                (hub.peers.is_empty(), hub.last_seen, hub.ever)
            };
            if !alone || !ever || crate::service::background(&app) {
                continue;
            }
            if since.is_some_and(|t| Instant::now().saturating_duration_since(t) > Duration::from_secs(6)) {
                log::info!("[lien] plus de client : arrêt");
                app.exit(0);
                return;
            }
        });
    }
    Ok(())
}

/// Un service de cette version tient-il déjà le poste ? Demandé **avant** d'ouvrir
/// quoi que ce soit : la relance périodique (`keepalive.rs`) lance un service
/// toutes les cinq minutes, et il ne doit rien toucher en passant.
///
/// Un service vivant mais muet (machine chargée) compte pour présent : deux
/// services, ce serait deux ponts et deux veilleurs.
pub fn already_serving(app: &AppHandle) -> bool {
    let mine = env!("CARGO_PKG_VERSION");
    let Some(card) = read_card(app).filter(|c| c.version == mine) else { return false };
    if ping(&card) {
        return true;
    }
    if std::env::args().any(|a| a == "--for-client") {
        return false;
    }
    for _ in 0..10 {
        if card.pid == std::process::id() || !ours_alive(card.pid) {
            return false;
        }
        std::thread::sleep(Duration::from_secs(2));
        if ping(&card) {
            return true;
        }
    }
    true
}

/// Ce numéro est-il celui d'un better-vibes vivant ? Le système rend les
/// numéros : après un redémarrage, celui de la carte peut être à n'importe qui.
#[cfg(windows)]
fn ours_alive(pid: u32) -> bool {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let Ok(me) = std::env::current_exe() else { return false };
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let found = unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        r.is_ok()
    };
    found
        && std::path::Path::new(&String::from_utf16_lossy(&buf[..len as usize])).file_name() == me.file_name()
}

#[cfg(not(windows))]
fn ours_alive(_pid: u32) -> bool {
    false
}

/// À l'arrêt du service : la carte ne décrit plus rien.
pub fn retire(app: &AppHandle) {
    if role() != Role::Service {
        return;
    }
    if let (Some(path), Some(card)) = (card_path(app), read_card(app)) {
        if card.pid == std::process::id() {
            let _ = std::fs::remove_file(path);
        }
    }
}

// ─── Côté client ─────────────────────────────────────────────────────────────

struct Remote {
    card: Card,
    agent: ureq::Agent,
    /// Les événements des fenêtres d'ici, vers le service.
    up: Mutex<Option<Sender<String>>>,
    id: String,
}

static REMOTE: OnceLock<Remote> = OnceLock::new();

fn ping(card: &Card) -> bool {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_millis(1500)))
        .build()
        .new_agent()
        .get(format!("http://127.0.0.1:{}/ping", card.port))
        .header("x-bv-token", &card.token)
        .call()
        .map(|r| r.status().as_u16() == 200)
        .unwrap_or(false)
}

/// Demande à un service de s'arrêter, et attend (cinq secondes au plus) qu'il
/// ne réponde plus. `true` : la place est libre.
fn take_over(card: &Card) -> bool {
    let _ = http()
        .post(format!("http://127.0.0.1:{}/quit", card.port))
        .header("x-bv-token", &card.token)
        .send_empty();
    for _ in 0..20 {
        std::thread::sleep(Duration::from_millis(250));
        if !ping(card) {
            return true;
        }
    }
    false
}

fn spawn_service() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(exe);
    // `--for-client` : lancé pour nous. S'il ne voit jamais arriver personne —
    // on a renoncé à l'attendre —, il ne reste pas là pour rien.
    cmd.arg("--service").arg("--for-client");
    // Les arguments de ce lancement qui le concernent (`--pair CODE`).
    let mut args = std::env::args().skip(1).peekable();
    while let Some(a) = args.next() {
        if a == "--pair" {
            if let Some(code) = args.next() {
                cmd.arg("--pair").arg(code);
            }
        } else if a.starts_with("--pair=") {
            cmd.arg(a);
        }
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Pas dans notre lot de processus (`jobs.rs`) : le service doit survivre
    // au client, c'est tout l'objet.
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Ce que le service a dit en nous accueillant.
pub struct Welcome {
    pub mcp_port: u16,
}

fn open_events(app: &AppHandle, card: &Card, id: &str) -> Result<(Welcome, TcpStream), String> {
    let stream = TcpStream::connect(("127.0.0.1", card.events)).map_err(|e| e.to_string())?;
    let _ = stream.set_nodelay(true);
    let mut out = stream.try_clone().map_err(|e| e.to_string())?;
    let hello = serde_json::json!({ "token": card.token, "client": id });
    out.write_all(format!("{hello}\n").as_bytes()).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut first = String::new();
    reader.read_line(&mut first).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&first).map_err(|_| "accueil illisible".to_string())?;
    if v.get("ok") != Some(&Value::Bool(true)) {
        return Err("le service a refusé".into());
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(75)));
    let welcome = Welcome {
        mcp_port: v.get("mcpPort").and_then(Value::as_u64).unwrap_or(0) as u16,
    };

    // La lecture : ce que le service et les autres clients émettent.
    let app = app.clone();
    std::thread::spawn(move || {
        let mut buf = String::new();
        loop {
            buf.clear();
            match reader.read_line(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let Ok(w) = serde_json::from_str::<Wire>(&buf) else { continue };
            if w.e == "link://bye" {
                log::warn!("[lien] le service s'arrête : on ferme");
                app.exit(0);
                return;
            }
            if w.e.is_empty() || !EVENTS.contains(&w.e.as_str()) {
                continue;
            }
            inject(&app, &w.e, &w.p);
        }
        lost(&app);
    });
    Ok((welcome, out))
}

/// Une mise à jour s'installe : le service s'arrête exprès, et il ne faut ni
/// le relancer ni redémarrer ce client — l'installeur s'en charge.
static UPDATING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// `mono`, `client` ou `service` : ce que l'interface a besoin de savoir pour
/// ne pas porter, dans une fenêtre visible, ce que le service porte déjà.
#[tauri::command]
pub fn link_role() -> &'static str {
    match role() {
        Role::Mono => "mono",
        Role::Client => "client",
        Role::Service => "service",
    }
}

/// Juste avant d'installer une mise à jour : l'exécutable va être remplacé, et
/// le service le tient ouvert. On lui demande de s'arrêter, et on attend qu'il
/// l'ait fait. Sans service séparé, rien à faire.
#[tauri::command(async)]
pub fn link_before_install(app: AppHandle) {
    crate::keepalive::postpone(&app);
    if role() != Role::Client {
        return;
    }
    UPDATING.store(true, std::sync::atomic::Ordering::SeqCst);
    let Some(r) = REMOTE.get() else { return };
    let _ = r
        .agent
        .post(format!("http://127.0.0.1:{}/quit", r.card.port))
        .header("x-bv-token", &r.card.token)
        .send_empty();
    for _ in 0..40 {
        std::thread::sleep(Duration::from_millis(250));
        if !ping(&r.card) {
            break;
        }
    }
}

/// Le service a disparu sous nos fenêtres. Elles ne peuvent plus rien : on le
/// relance et on les recharge — elles relisent tout depuis lui, comme à
/// l'ouverture. Ce qui tournait est perdu avec lui, et le fil le dira
/// (« coupé »), comme après une fermeture de l'application.
fn lost(app: &AppHandle) {
    if UPDATING.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    log::error!("[lien] le service ne répond plus : relance");
    if let Some(r) = REMOTE.get() {
        *held(&r.up) = None;
    }
    std::thread::sleep(Duration::from_secs(1));
    // Quitter l'application coupe aussi le lien : rien à relancer alors.
    if app.webview_windows().is_empty() {
        return;
    }
    // Le plus simple qui soit juste : repartir. Les fenêtres retrouvent leur
    // place (taille, projet dans l'URL) au relancement.
    app.restart();
}

/// Branche ce processus sur le service, en le lançant s'il le faut. `None` :
/// pas de service joignable — l'appelant redevient un processus unique.
pub fn connect(app: &AppHandle) -> Option<Welcome> {
    let mine = env!("CARGO_PKG_VERSION");
    let mut spawned = false;
    let deadline = Instant::now() + Duration::from_secs(30);
    let card = loop {
        match read_card(app).filter(ping) {
            Some(card) if card.version == mine => break card,
            // Une autre version : celle d'avant la mise à jour. Elle s'arrête,
            // et la nôtre prend la suite.
            Some(card) => {
                let _ = http()
                    .post(format!("http://127.0.0.1:{}/quit", card.port))
                    .header("x-bv-token", &card.token)
                    .send_empty();
                std::thread::sleep(Duration::from_millis(1500));
            }
            None => {
                if !spawned {
                    if let Err(e) = spawn_service() {
                        log::error!("[lien] service impossible à lancer : {e}");
                        return None;
                    }
                    spawned = true;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        }
        if Instant::now() > deadline {
            log::error!("[lien] le service n'a pas répondu en trente secondes");
            return None;
        }
    };

    let mut id = [0u8; 8];
    let _ = getrandom::fill(&mut id);
    let id: String = id.iter().map(|b| format!("{b:02x}")).collect();
    let (welcome, mut out) = match open_events(app, &card, &id) {
        Ok(x) => x,
        Err(e) => {
            log::error!("[lien] événements : {e}");
            return None;
        }
    };

    let (tx, rx) = channel::<String>();
    std::thread::spawn(move || {
        while let Ok(text) = rx.recv() {
            if out.write_all(text.as_bytes()).is_err() {
                break;
            }
        }
    });
    let _ = REMOTE.set(Remote {
        card,
        agent: http(),
        up: Mutex::new(Some(tx)),
        id,
    });

    for name in EVENTS {
        let name = name.to_string();
        app.listen_any(name.clone(), move |event| {
            if take_injected(&name, event.payload()) {
                return;
            }
            send_up(&line(&name, event.payload()));
        });
    }
    log::info!("[lien] branché sur le service");
    Some(welcome)
}

fn send_up(text: &str) {
    if let Some(r) = REMOTE.get() {
        if let Some(tx) = held(&r.up).as_ref() {
            let _ = tx.send(text.to_string());
        }
    }
}

/// Dit au service quel projet une fenêtre d'ici montre (`None` : plus aucun).
/// C'est ce qui lui fait lâcher un projet qu'il suivait seul.
pub fn hold(label: &str, project: Option<&str>) {
    if role() != Role::Client {
        return;
    }
    let payload = serde_json::json!({ "label": label, "project": project });
    send_up(&line("link://holds", &payload.to_string()));
}

/// Appelle une commande du moteur depuis le client, hors de toute fenêtre.
pub fn call(cmd: &str, args: Value) -> Result<Value, String> {
    let r = REMOTE.get().ok_or("pas de service")?;
    let mut resp = invoke(r, cmd, &args.to_string())?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .with_config()
        .limit(512 * 1024 * 1024)
        .read_to_string()
        .map_err(|e| format!("service : réponse illisible ({e})"))?;
    let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    match status {
        200 => Ok(value),
        422 => Err(match value {
            Value::String(s) => s,
            other => other.to_string(),
        }),
        other => Err(format!("service : réponse {other}")),
    }
}

/// Le répartiteur du client : ce qui n'est pas à lui part au service.
///
/// Autour du répartiteur que `generate_handler!` fabrique, comme `watched` :
/// un seul endroit, et aucune commande n'a à savoir où elle s'exécute.
pub fn routed<F>(handler: F) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static
where
    F: Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        if role() != Role::Client {
            return handler(invoke);
        }
        if local(invoke.message.command()) {
            // Le registre des projets est écrit par le service : ce que les
            // commandes d'ici en lisent doit être frais.
            if READS_REGISTRY.contains(&invoke.message.command()) {
                crate::projects::refresh(invoke.message.webview().app_handle());
            }
            return handler(invoke);
        }
        let cmd = invoke.message.command().to_string();
        let mut args = match invoke.message.payload() {
            InvokeBody::Json(v) => v.clone(),
            InvokeBody::Raw(_) => Value::Null,
        };
        // Qui appelle : la commande arrivera par la fenêtre de service, et
        // celles qui dépendent de la fenêtre d'origine le liront ici.
        if let Value::Object(map) = &mut args {
            map.insert(
                "viaClient".into(),
                Value::String(invoke.message.webview().label().to_string()),
            );
        }
        let resolver = invoke.resolver;
        // Sur son propre fil : l'appel attend le service, et le fil de
        // l'interface ne doit attendre personne.
        std::thread::spawn(move || match call_raw(&cmd, args) {
            Ok(v) => resolver.resolve(v),
            Err(v) => resolver.reject(v),
        });
        true
    }
}

/// Comme `call`, mais l'erreur garde sa forme : ce que la commande a rejeté
/// arrive tel quel à la fenêtre qui attendait.
fn call_raw(cmd: &str, args: Value) -> Result<Value, Value> {
    let r = REMOTE.get().ok_or(Value::String("pas de service".into()))?;
    let mut resp = invoke(r, cmd, &args.to_string()).map_err(Value::String)?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .with_config()
        .limit(512 * 1024 * 1024)
        .read_to_string()
        .map_err(|e| Value::String(format!("service : réponse illisible ({e})")))?;
    let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    match status {
        200 => Ok(value),
        422 => Err(value),
        other => Err(Value::String(format!("service : réponse {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reessaie_le_passager_puis_renonce() {
        let mut n = 0;
        let r: Result<u32, &str> = retrying(&[1, 1], || {
            n += 1;
            if n < 3 { Err("pris") } else { Ok(n) }
        }, |_| true);
        assert_eq!(r, Ok(3), "réussit au troisième essai");

        let mut n = 0;
        let r: Result<(), &str> = retrying(&[1, 1], || {
            n += 1;
            Err("pris")
        }, |_| true);
        assert_eq!((r, n), (Err("pris"), 3), "un essai, puis un par attente");

        let mut n = 0;
        let r: Result<(), &str> = retrying(&[1, 1], || {
            n += 1;
            Err("refus")
        }, |_| false);
        assert_eq!((r, n), (Err("refus"), 1), "une erreur durable n'est pas réessayée");
    }

    #[test]
    fn seul_ce_qui_n_est_pas_parti_se_reessaie() {
        use std::io::{Error, ErrorKind};
        // 10048 sous Windows : le cas signalé.
        assert!(unreached(&ureq::Error::Io(Error::from(ErrorKind::AddrInUse))));
        assert!(unreached(&ureq::Error::Io(Error::from(ErrorKind::ConnectionRefused))));
        assert!(unreached(&ureq::Error::ConnectionFailed));
        // Coupé en cours d'échange : la commande a peut-être tourné.
        assert!(!unreached(&ureq::Error::Io(Error::from(ErrorKind::ConnectionReset))));
        assert!(!unreached(&ureq::Error::Timeout(ureq::Timeout::Global)));
    }

    #[test]
    fn un_service_qui_redemarre_est_attendu() {
        // Un port réservé puis rendu : personne n'y écoute, la connexion est
        // refusée. Le service arrive pendant les essais : l'appel passe.
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let late = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            let server = tiny_http::Server::http(("127.0.0.1", port)).unwrap();
            let req = server.recv().unwrap();
            let _ = req.respond(tiny_http::Response::from_string("true"));
        });
        let remote = Remote {
            card: Card { port, events: 0, token: "t".into(), pid: 0, version: "x".into() },
            agent: http(),
            up: Mutex::new(None),
            id: "c".into(),
        };
        let resp = invoke(&remote, "ping", "{}").expect("joint au deuxième ou troisième essai");
        assert_eq!(resp.status().as_u16(), 200);
        late.join().unwrap();
    }

    #[test]
    fn injecte_puis_tait() {
        let key = ("agent://said", "{\"a\":1}");
        *held(injected())
            .entry((key.0.to_string(), key.1.to_string()))
            .or_insert(0) += 2;
        assert!(take_injected(key.0, key.1));
        assert!(take_injected(key.0, key.1));
        assert!(!take_injected(key.0, key.1), "la troisième fois, c'est un vrai événement");
    }

    #[test]
    fn une_ligne_par_evenement() {
        assert_eq!(line("a://b", "{\"x\":1}"), "{\"e\":\"a://b\",\"p\":{\"x\":1}}\n");
        assert_eq!(line("a://b", ""), "{\"e\":\"a://b\",\"p\":null}\n");
        let w: Wire = serde_json::from_str(&line("a://b", "[1,2]")).unwrap();
        assert_eq!(w.e, "a://b");
        assert_eq!(w.p, serde_json::json!([1, 2]));
    }

    #[test]
    fn service_demande() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>().into_iter();
        assert!(wants_service(args(&["--service"])));
        assert!(wants_service(args(&["--background", "--pair", "X"])));
        assert!(!wants_service(args(&[])));
        assert!(!wants_service(args(&["--pair", "X"])));
    }

    /// Tout événement que le moteur émet doit traverser. On relit le code
    /// plutôt que de s'en souvenir : c'est l'oubli qui ne se voit qu'en deux
    /// processus, donc jamais en développement.
    #[test]
    fn events_listed() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut missing = Vec::new();
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            // Ce qui ne concerne que des fenêtres reste où il est émis.
            if name == "preview.rs" || name == "windows.rs" || name == "link.rs" {
                continue;
            }
            // Du service à sa propre fenêtre cachée : ne sort jamais du processus.
            // La porte non plus : ses demandes vont au pont, qui vit dans le
            // processus du moteur, et ne regardent aucune fenêtre.
            const INSIDE: &[&str] = &["service://mount", "gate://request"];
            let text = std::fs::read_to_string(&path).unwrap();
            for (i, _) in text.match_indices(".emit(") {
                let mut end = (i + 200).min(text.len());
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                let rest = &text[i..end];
                let Some(start) = rest.find('"') else { continue };
                let Some(len) = rest[start + 1..].find('"') else { continue };
                let event = &rest[start + 1..start + 1 + len];
                if event.contains("://") && !EVENTS.contains(&event) && !INSIDE.contains(&event) {
                    missing.push(format!("{name}: {event}"));
                }
            }
        }
        assert!(missing.is_empty(), "événements absents de EVENTS : {missing:?}");
    }

    #[test]
    fn local_ne_part_pas() {
        assert!(local("open_project"));
        assert!(local("plugin:window|close"));
        assert!(!local("agent_prompt"));
    }
}
