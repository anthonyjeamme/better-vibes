//! La porte : ce que le poste accepte de l'extérieur **sans passer par la base**.
//!
//! **Ce qui change.** Jusqu'ici, un téléphone ne parlait au poste qu'à travers
//! Supabase : il déposait une ligne dans `requests`, la base vérifiait ses
//! droits et la tamponnait, le pont (`src/store/bridge.ts`) la lisait. La porte
//! est un second chemin, direct : une requête HTTP qui arrive au service. Plus
//! tard, un tunnel la rendra joignable de dehors ; ici, elle n'écoute que sur
//! la boucle locale.
//!
//! **Ce que la porte n'est pas : le lien.** Le port du lien (`link.rs`)
//! exécute n'importe quelle commande du moteur pour qui a le jeton — c'est
//! fait pour les fenêtres de cette machine, et il ne sortira jamais d'ici. La
//! porte n'accepte que les gestes qu'on accepte déjà de la base : envoyer un
//! message, ouvrir un fil, noter, renommer, faire avancer une file, lancer une
//! commande déclarée, répondre à une question. Rien d'autre n'a de route.
//!
//! **Qui a le droit.** Chaque appareil a une paire de clés ECDSA P-256 ; la
//! clé privée ne quitte pas l'appareil, la publique est déposée sous son compte
//! (`supabase/devices.sql`). Le pont relit chaque minute, pour cette machine,
//! la liste des clés valides avec les droits de leur propriétaire sur chaque
//! projet (`machine_rights`, `machine_keys`), et nous la donne (`gate_trust_set`). Chaque
//! requête est signée ; on vérifie ici, seuls :
//!
//! 1. la clé est connue et en cours (une clé révoquée sort de la liste) ;
//! 2. la signature couvre la machine, la méthode, le chemin, l'heure, un aléa
//!    et l'empreinte du corps — rien ne se rejoue sur une autre machine, sur
//!    une autre route, ni avec un autre contenu ;
//! 3. l'heure est à moins d'une minute de la nôtre, et l'aléa n'a jamais
//!    servi : une requête captée ne se rejoue pas ;
//! 4. le niveau de l'auteur sur ce projet suffit à ce geste — les mêmes seuils
//!    que la base (`request_allowed`, `access.sql`).
//!
//! Tout refus d'authentification répond la même chose, sans dire laquelle des
//! vérifications a échoué : le détail va au journal du poste.
//!
//! **Puis le pont exécute.** Une requête admise part au pont par l'événement
//! `gate://request`, sous la forme d'une demande de la base, auteur et droits
//! tamponnés par nous. Le pont la traite par le même code que les autres et
//! nous rend son issue (`gate_reply`).

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::held::held;

/// L'écart d'horloge toléré entre l'appareil et le poste.
const SKEW_MS: u64 = 60_000;
/// Un aléa est retenu au moins le double : au-delà, l'heure seule le refuse.
const NONCE_KEEP_MS: u64 = 2 * SKEW_MS;
/// Au-delà, on purge — et s'il en reste trop, c'est une attaque : on refuse.
const NONCE_MAX: usize = 20_000;
/// Un corps plus gros n'est pas une demande : les images passent à part.
const BODY_MAX: u64 = 256 * 1024;
/// Le temps qu'on laisse au pont pour rendre l'issue. Au-delà, la demande
/// continue, et on répond « acceptée » : le connecteur vocal abandonne un
/// outil au bout d'une trentaine de secondes.
const REPLY_WAIT: Duration = Duration::from_secs(20);
/// Une liste relue sur le disque au démarrage ne vaut que ce délai : au-delà,
/// une clé révoquée entre-temps passerait encore. Le pont la renouvelle dès
/// que la base répond.
const TRUST_STALE_MS: u64 = 24 * 3_600_000;

/// Ce qu'un compte peut faire sur un projet de ce poste.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Right {
    pub user: String,
    #[serde(default)]
    pub name: String,
    /// La ligne du projet dans la base : c'est le nom que l'appareil connaît.
    pub project: String,
    pub level: u8,
    pub commands: bool,
}

/// Une clé publique qu'on reconnaît.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    pub device: String,
    /// Le compte de l'appareil. **Absent : un relais** — le connecteur vocal,
    /// qui parle au nom de la personne qu'il a lui-même authentifiée et la
    /// nomme dans `x-bv-actor`. Ses droits restent ceux de cette personne.
    #[serde(default)]
    pub user: Option<String>,
    /// Le point P-256 non compressé, en base64url.
    pub key: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trust {
    /// L'identifiant de cette machine dans la base : il est dans ce que l'on
    /// signe, pour qu'une requête faite pour un poste ne serve pas à un autre.
    pub machine: String,
    /// Le compte qui fait tourner la machine : une demande de lui n'est pas
    /// celle d'un invité (`authorOf`, `bridge.ts`).
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub rights: Vec<Right>,
    #[serde(default)]
    pub keys: Vec<Key>,
    /// Quand la base l'a donnée (ms depuis l'époque).
    #[serde(default)]
    pub at: u64,
}

/// Qui parle, une fois la signature vérifiée.
#[derive(Clone, Debug, PartialEq)]
pub struct Caller {
    pub device: String,
    pub user: String,
    pub name: String,
    /// Venu par un relais (le connecteur vocal), pas d'un appareil à soi.
    pub relayed: bool,
}

/// Pourquoi on refuse. `Auth` ne sort jamais en détail vers l'appelant.
#[derive(Debug, PartialEq)]
pub enum Refusal {
    Auth(&'static str),
    Forbidden(&'static str),
    Bad(&'static str),
}

/// Les en-têtes qui portent la signature.
#[derive(Default, Debug)]
pub struct Signed {
    pub device: String,
    pub time: String,
    pub nonce: String,
    pub signature: String,
    /// `x-bv-actor` : pour un relais, la personne au nom de qui il parle.
    /// Pour un appareil, vide ou son propre compte.
    pub actor: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn b64(s: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .ok()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Ce que l'appareil signe. Une ligne par élément : aucun ne contient de
/// retour à la ligne (on refuse ceux qui en auraient).
pub fn message(
    machine: &str,
    method: &str,
    path: &str,
    time: &str,
    nonce: &str,
    actor: &str,
    body: &[u8],
) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, body);
    format!(
        "bv1\n{machine}\n{method}\n{path}\n{time}\n{nonce}\n{actor}\n{}",
        hex(digest.as_ref())
    )
}

/// Les aléas déjà vus, avec l'heure où on les a vus.
#[derive(Default)]
pub struct Nonces(HashMap<String, u64>);

impl Nonces {
    /// Vrai si l'aléa est neuf — et il ne l'est plus ensuite.
    fn take(&mut self, nonce: &str, now: u64) -> bool {
        if self.0.len() >= NONCE_MAX / 2 {
            self.0.retain(|_, seen| now.saturating_sub(*seen) < NONCE_KEEP_MS);
        }
        if self.0.len() >= NONCE_MAX || self.0.contains_key(nonce) {
            return false;
        }
        self.0.insert(nonce.to_string(), now);
        true
    }
}

/// **La vérification entière, sans réseau ni Tauri** : c'est ce que les tests
/// rejouent. L'aléa n'est consommé qu'une fois la signature reconnue — sans
/// quoi n'importe qui remplirait la liste.
pub fn verify(
    trust: &Trust,
    method: &str,
    path: &str,
    h: &Signed,
    body: &[u8],
    now: u64,
    nonces: &mut Nonces,
) -> Result<Caller, Refusal> {
    if trust.machine.is_empty() {
        return Err(Refusal::Auth("aucune liste de clés"));
    }
    let clean = |s: &str| !s.is_empty() && s.len() <= 128 && !s.contains('\n');
    if !clean(&h.device) || !clean(&h.time) || !clean(&h.signature) {
        return Err(Refusal::Auth("en-têtes manquants"));
    }
    if h.actor.len() > 64 || h.actor.contains('\n') {
        return Err(Refusal::Auth("auteur illisible"));
    }
    if h.nonce.len() < 16
        || h.nonce.len() > 64
        || !h.nonce.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(Refusal::Auth("aléa invalide"));
    }
    let time: u64 = h.time.parse().map_err(|_| Refusal::Auth("heure illisible"))?;
    if time.abs_diff(now) > SKEW_MS {
        return Err(Refusal::Auth("heure hors fenêtre"));
    }
    let entry = trust
        .keys
        .iter()
        .find(|e| e.device == h.device)
        .ok_or(Refusal::Auth("appareil inconnu"))?;
    let key = b64(&entry.key).ok_or(Refusal::Auth("clé illisible"))?;
    let signature = b64(&h.signature).ok_or(Refusal::Auth("signature illisible"))?;
    let signed = message(&trust.machine, method, path, &h.time, &h.nonce, &h.actor, body);
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &key)
        .verify(signed.as_bytes(), &signature)
        .map_err(|_| Refusal::Auth("signature fausse"))?;
    // Qui parle : le compte de l'appareil, ou celui que nomme le relais.
    let (user, relayed) = match &entry.user {
        Some(u) if h.actor.is_empty() || &h.actor == u => (u.clone(), false),
        Some(_) => return Err(Refusal::Auth("auteur usurpé")),
        None if h.actor.is_empty() => return Err(Refusal::Auth("relais sans auteur")),
        None => (h.actor.clone(), true),
    };
    if !nonces.take(&h.nonce, now) {
        return Err(Refusal::Auth("aléa déjà vu"));
    }
    let name = trust
        .rights
        .iter()
        .find(|r| r.user == user && !r.name.is_empty())
        .map(|r| r.name.clone())
        .unwrap_or_default();
    Ok(Caller { device: entry.device.clone(), user, name, relayed })
}

/// Les droits d'un compte sur un projet.
pub fn rights(trust: &Trust, user: &str, project: &str) -> (u8, bool) {
    trust
        .rights
        .iter()
        .filter(|e| e.user == user && e.project == project)
        .fold((0, false), |(l, c), e| (l.max(e.level), c || e.commands))
}

/// Les gestes qui ont une route, et le niveau que chacun exige — ceux de la
/// base (`request_allowed`). Un geste absent d'ici n'existe pas pour la porte.
pub fn allowed(kind: &str, payload: &Value, level: u8, commands: bool) -> Result<(), Refusal> {
    let need = match kind {
        "command" => return if commands { Ok(()) } else { Err(Refusal::Forbidden("commandes non permises")) },
        "chain" if payload.get("action").and_then(Value::as_str) == Some("approve") => 3,
        "answer" => 3,
        // Un process : regarder, lancer, trancher une porte.
        "process" => match payload.get("action").and_then(Value::as_str) {
            Some("list" | "read") => 1,
            Some("start") => 2,
            Some("answer") => 3,
            _ => return Err(Refusal::Bad("geste inconnu")),
        },
        // `embed` : l'état des serveurs d'une page posée dans un fil. Il sonde
        // des ports de ce poste, donc pas pour un simple lecteur. Rien ne se
        // lance par là.
        "message" | "note" | "chain" | "rename" | "archive" | "unarchive" | "embed" => 2,
        "search" => 1,
        _ => return Err(Refusal::Bad("geste inconnu")),
    };
    if level >= need {
        Ok(())
    } else if level == 0 {
        Err(Refusal::Forbidden("pas d'accès à ce projet"))
    } else {
        Err(Refusal::Forbidden("niveau insuffisant"))
    }
}

// ─── L'état du service ──────────────────────────────────────────────────────

#[derive(Default)]
struct Gate {
    trust: Trust,
    nonces: Nonces,
    waiting: HashMap<String, Sender<(bool, Value)>>,
    port: u16,
}

fn gate() -> &'static Mutex<Gate> {
    static G: OnceLock<Mutex<Gate>> = OnceLock::new();
    G.get_or_init(Default::default)
}

fn trust_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("gate-trust.json"))
}

fn new_id() -> String {
    let mut b = [0u8; 12];
    let _ = getrandom::fill(&mut b);
    hex(&b)
}

/// La liste des clés, donnée par le pont après lecture de la base.
#[tauri::command(async)]
pub fn gate_trust_set(app: AppHandle, mut trust: Trust) -> Result<usize, String> {
    trust.at = now_ms();
    trust.keys.retain(|e| b64(&e.key).is_some_and(|k| k.len() == 65));
    let n = trust.keys.len();
    if let Some(path) = trust_path(&app) {
        let raw = serde_json::to_string(&trust).map_err(|e| e.to_string())?;
        if let Err(e) = crate::fsx::write_atomic(&path, raw) {
            log::warn!("[porte] liste non gardée : {e}");
        }
    }
    held(gate()).trust = trust;
    Ok(n)
}

/// L'issue d'une demande, rendue par le pont.
#[tauri::command(async)]
pub fn gate_reply(id: String, ok: bool, result: Value) {
    if let Some(tx) = held(gate()).waiting.remove(&id) {
        let _ = tx.send((ok, result));
    }
}

/// Le port de la porte, pour le tunnel. Zéro : elle n'écoute pas.
#[tauri::command(async)]
pub fn gate_port() -> u16 {
    port()
}

pub fn port() -> u16 {
    held(gate()).port
}

/// **Les pages qui ont le droit de nous appeler depuis un navigateur** : l'app
/// du téléphone, en ligne et en développement. La signature fait la sécurité ;
/// ceci empêche seulement une autre page d'essayer.
const ORIGINS: &[&str] = &[
    "https://mobile.bettervibes.app",
    "https://better-vibes-mobile.vercel.app",
    "http://localhost:1432",
    "http://127.0.0.1:1432",
];

fn h(name: &str, value: &str) -> tiny_http::Header {
    tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("en-tête valide")
}

fn respond(request: tiny_http::Request, code: u16, body: Value) {
    let origin = header(&request, "origin");
    let mut response = tiny_http::Response::from_string(body.to_string())
        .with_status_code(code)
        .with_header(h("Content-Type", "application/json"))
        .with_header(h("Cache-Control", "no-store"));
    if ORIGINS.contains(&origin.as_str()) {
        response = response
            .with_header(h("Access-Control-Allow-Origin", &origin))
            .with_header(h("Vary", "Origin"))
            .with_header(h("Access-Control-Allow-Methods", "GET, POST, OPTIONS"))
            .with_header(h(
                "Access-Control-Allow-Headers",
                "content-type, x-bv-device, x-bv-time, x-bv-nonce, x-bv-signature, x-bv-actor",
            ))
            .with_header(h("Access-Control-Max-Age", "600"));
    }
    let _ = request.respond(response);
}

fn header(request: &tiny_http::Request, name: &'static str) -> String {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.as_str().to_string())
        .unwrap_or_default()
}

#[derive(Deserialize)]
struct Asked {
    kind: String,
    project_id: String,
    #[serde(default)]
    conversation_id: Option<String>,
    #[serde(default)]
    payload: Value,
}

fn serve(app: &AppHandle, mut request: tiny_http::Request) {
    let method = request.method().as_str().to_ascii_uppercase();
    let path = request.url().to_string();
    match (method.as_str(), path.as_str()) {
        // Pour savoir si la porte répond — sans rien dire du poste.
        ("GET", "/v1/ping") => return respond(request, 200, json!({ "ok": true })),
        // Le navigateur demande avant d'envoyer des en-têtes à lui.
        ("OPTIONS", "/v1/requests") => return respond(request, 204, Value::Null),
        ("POST", "/v1/requests") => {}
        _ => return respond(request, 404, json!({ "error": "introuvable" })),
    }
    if request.body_length().is_some_and(|n| n as u64 > BODY_MAX) {
        return respond(request, 413, json!({ "error": "trop gros" }));
    }
    let mut body = Vec::new();
    if request.as_reader().take(BODY_MAX + 1).read_to_end(&mut body).is_err() || body.len() as u64 > BODY_MAX {
        return respond(request, 413, json!({ "error": "trop gros" }));
    }
    let signed = Signed {
        device: header(&request, "x-bv-device"),
        time: header(&request, "x-bv-time"),
        nonce: header(&request, "x-bv-nonce"),
        signature: header(&request, "x-bv-signature"),
        actor: header(&request, "x-bv-actor"),
    };

    let (caller, trust) = {
        let mut g = held(gate());
        let g = &mut *g;
        let fresh = now_ms();
        match verify(&g.trust, &method, &path, &signed, &body, fresh, &mut g.nonces) {
            Ok(c) => (c, g.trust.clone()),
            Err(Refusal::Auth(why)) => {
                log::warn!("[porte] refusé ({why}) : appareil {:?}", signed.device);
                return respond(request, 401, json!({ "error": "non autorisé" }));
            }
            Err(_) => return respond(request, 401, json!({ "error": "non autorisé" })),
        }
    };

    let Ok(asked) = serde_json::from_slice::<Asked>(&body) else {
        return respond(request, 400, json!({ "error": "demande illisible" }));
    };
    let (level, commands) = rights(&trust, &caller.user, &asked.project_id);
    if let Err(r) = allowed(&asked.kind, &asked.payload, level, commands) {
        let why = match r {
            Refusal::Forbidden(w) | Refusal::Bad(w) | Refusal::Auth(w) => w,
        };
        log::info!("[porte] {} : {} refusé ({why})", caller.name, asked.kind);
        let code = if matches!(r, Refusal::Bad(_)) { 400 } else { 403 };
        return respond(request, code, json!({ "error": why }));
    }

    // Sous la forme d'une demande de la base : le pont n'a qu'un code.
    let id = new_id();
    let (tx, rx) = channel();
    held(gate()).waiting.insert(id.clone(), tx);
    let sent = app.emit(
        "gate://request",
        json!({
            "id": id,
            "request": {
                "id": format!("gate-{id}"),
                "kind": asked.kind,
                "project_id": asked.project_id,
                "conversation_id": asked.conversation_id,
                "payload": asked.payload,
                "status": "pending",
                "user_id": trust.account,
                "actor": caller.user,
                "actor_name": caller.name,
                "rights": { "level": level, "commands": commands },
            }
        }),
    );
    if sent.is_err() {
        held(gate()).waiting.remove(&id);
        return respond(request, 503, json!({ "error": "le poste n'est pas prêt" }));
    }
    log::info!(
        "[porte] {}{} : {} admis",
        caller.name,
        if caller.relayed { " (relais)" } else { "" },
        asked.kind
    );
    match rx.recv_timeout(REPLY_WAIT) {
        Ok((true, result)) => respond(request, 200, json!({ "status": "done", "result": result })),
        Ok((false, result)) => respond(request, 422, json!({ "status": "failed", "error": result })),
        Err(_) => {
            held(gate()).waiting.remove(&id);
            respond(request, 202, json!({ "status": "accepted" }))
        }
    }
}

/// Ouvre la porte, sur la boucle locale seulement, là où tourne le moteur.
pub fn open(app: &AppHandle) -> Result<u16, String> {
    // La liste d'avant, si elle est récente : le poste sait qui reconnaître
    // avant même que la base réponde.
    if let Some(trust) = trust_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Trust>(&raw).ok())
    {
        if now_ms().saturating_sub(trust.at) < TRUST_STALE_MS {
            held(gate()).trust = trust;
        }
    }
    let server = crate::link::bind_http("porte")?;
    let port = server.server_addr().to_ip().ok_or("porte : adresse illisible")?.port();
    held(gate()).port = port;
    let app = app.clone();
    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            let app = app.clone();
            std::thread::spawn(move || serve(&app, request));
        }
    });
    log::info!("[porte] à l'écoute sur 127.0.0.1:{port}");
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};

    const MACHINE: &str = "m-1";

    struct Device {
        pair: EcdsaKeyPair,
        id: String,
    }

    fn device(id: &str) -> Device {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        Device { pair, id: id.into() }
    }

    fn enc(b: &[u8]) -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
    }

    fn key(d: &Device, user: Option<&str>) -> Key {
        Key {
            device: d.id.clone(),
            user: user.map(Into::into),
            key: enc(d.pair.public_key().as_ref()),
        }
    }

    fn right(user: &str, project: &str, level: u8, commands: bool) -> Right {
        Right { user: user.into(), name: user.into(), project: project.into(), level, commands }
    }

    fn sign_as(d: &Device, machine: &str, path: &str, time: u64, nonce: &str, actor: &str, body: &[u8]) -> Signed {
        let m = message(machine, "POST", path, &time.to_string(), nonce, actor, body);
        let sig = d.pair.sign(&SystemRandom::new(), m.as_bytes()).unwrap();
        Signed {
            device: d.id.clone(),
            time: time.to_string(),
            nonce: nonce.into(),
            signature: enc(sig.as_ref()),
            actor: actor.into(),
        }
    }

    fn sign(d: &Device, machine: &str, path: &str, time: u64, nonce: &str, body: &[u8]) -> Signed {
        sign_as(d, machine, path, time, nonce, "", body)
    }

    fn setup() -> (Trust, Device, Device) {
        let anne = device("dev-anne");
        let tony = device("dev-tony");
        let trust = Trust {
            machine: MACHINE.into(),
            account: "tony".into(),
            rights: vec![
                right("tony", "site", 4, true),
                right("anne", "site", 2, false),
                right("anne", "maison", 3, true),
                right("boris", "site", 2, false),
            ],
            keys: vec![key(&tony, Some("tony")), key(&anne, Some("anne"))],
            at: 0,
        };
        (trust, anne, tony)
    }

    const NOW: u64 = 1_800_000_000_000;
    const BODY: &[u8] = br#"{"kind":"message","project_id":"site","payload":{"text":"x"}}"#;
    const PATH: &str = "/v1/requests";

    #[test]
    fn une_requete_signee_passe() {
        let (trust, anne, _) = setup();
        let h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000001", BODY);
        let c = verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()).unwrap();
        assert_eq!(c.user, "anne");
    }

    #[test]
    fn rien_ne_se_rejoue() {
        let (trust, anne, _) = setup();
        let mut n = Nonces::default();
        let h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000002", BODY);
        assert!(verify(&trust, "POST", PATH, &h, BODY, NOW, &mut n).is_ok());
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW + 1000, &mut n),
            Err(Refusal::Auth("aléa déjà vu"))
        );
    }

    #[test]
    fn une_requete_trop_vieille_ou_du_futur_est_refusee() {
        let (trust, anne, _) = setup();
        let old = sign(&anne, MACHINE, PATH, NOW - SKEW_MS - 1, "nonce-0000000003", BODY);
        assert_eq!(
            verify(&trust, "POST", PATH, &old, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("heure hors fenêtre"))
        );
        let late = sign(&anne, MACHINE, PATH, NOW + SKEW_MS + 1, "nonce-0000000004", BODY);
        assert!(verify(&trust, "POST", PATH, &late, BODY, NOW, &mut Nonces::default()).is_err());
    }

    #[test]
    fn un_corps_change_casse_la_signature() {
        let (trust, anne, _) = setup();
        let h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000005", BODY);
        let other = br#"{"kind":"command","project_id":"maison","payload":{}}"#;
        assert_eq!(
            verify(&trust, "POST", PATH, &h, other, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("signature fausse"))
        );
    }

    #[test]
    fn une_requete_pour_une_autre_machine_ne_sert_pas_ici() {
        let (trust, anne, _) = setup();
        let h = sign(&anne, "autre-machine", PATH, NOW, "nonce-0000000006", BODY);
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("signature fausse"))
        );
    }

    #[test]
    fn ni_sur_une_autre_route() {
        let (trust, anne, _) = setup();
        let h = sign(&anne, MACHINE, "/v1/autre", NOW, "nonce-0000000007", BODY);
        assert!(verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()).is_err());
    }

    #[test]
    fn la_cle_d_un_autre_appareil_ne_signe_pas_pour_lui() {
        let (trust, anne, tony) = setup();
        // Anne signe, mais se fait passer pour l'appareil de Tony.
        let mut h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000008", BODY);
        h.device = tony.id.clone();
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("signature fausse"))
        );
    }

    #[test]
    fn un_appareil_revoque_ou_inconnu_est_refuse() {
        let (mut trust, anne, _) = setup();
        trust.keys.retain(|e| e.user.as_deref() != Some("anne"));
        let h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000009", BODY);
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("appareil inconnu"))
        );
    }

    #[test]
    fn sans_liste_rien_ne_passe() {
        let (_, anne, _) = setup();
        let h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000010", BODY);
        assert!(verify(&Trust::default(), "POST", PATH, &h, BODY, NOW, &mut Nonces::default()).is_err());
    }

    #[test]
    fn un_alea_refuse_avant_signature_ne_remplit_pas_la_liste() {
        let (trust, anne, _) = setup();
        let mut n = Nonces::default();
        let mut h = sign(&anne, MACHINE, PATH, NOW, "nonce-0000000011", BODY);
        h.signature = enc(&[0u8; 64]);
        assert!(verify(&trust, "POST", PATH, &h, BODY, NOW, &mut n).is_err());
        assert!(n.0.is_empty());
    }

    #[test]
    fn un_appareil_ne_parle_pas_au_nom_d_un_autre() {
        let (trust, anne, _) = setup();
        let h = sign_as(&anne, MACHINE, PATH, NOW, "nonce-0000000020", "tony", BODY);
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("auteur usurpé"))
        );
        let h = sign_as(&anne, MACHINE, PATH, NOW, "nonce-0000000021", "anne", BODY);
        assert!(verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()).is_ok());
    }

    #[test]
    fn un_relais_parle_au_nom_de_quelqu_un_avec_ses_droits() {
        let (mut trust, _, _) = setup();
        let relay = device("relais-vocal");
        trust.keys.push(key(&relay, None));
        let h = sign_as(&relay, MACHINE, PATH, NOW, "nonce-0000000022", "boris", BODY);
        let c = verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()).unwrap();
        assert_eq!((c.user.as_str(), c.relayed), ("boris", true));
        assert_eq!(rights(&trust, &c.user, "site"), (2, false));
        // Sans auteur, un relais ne parle pour personne.
        let h = sign(&relay, MACHINE, PATH, NOW, "nonce-0000000023", BODY);
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("relais sans auteur"))
        );
        // Et l'auteur est signé : le changer en route casse la signature.
        let mut h = sign_as(&relay, MACHINE, PATH, NOW, "nonce-0000000024", "boris", BODY);
        h.actor = "tony".into();
        assert_eq!(
            verify(&trust, "POST", PATH, &h, BODY, NOW, &mut Nonces::default()),
            Err(Refusal::Auth("signature fausse"))
        );
    }

    #[test]
    fn les_droits_sont_ceux_du_projet() {
        let (trust, _, _) = setup();
        assert_eq!(rights(&trust, "anne", "site"), (2, false));
        assert_eq!(rights(&trust, "anne", "maison"), (3, true));
        assert_eq!(rights(&trust, "anne", "v3"), (0, false));
        let v = Value::Null;
        assert!(allowed("message", &v, 2, false).is_ok());
        assert_eq!(allowed("message", &v, 0, false), Err(Refusal::Forbidden("pas d'accès à ce projet")));
        assert_eq!(allowed("answer", &v, 2, false), Err(Refusal::Forbidden("niveau insuffisant")));
        assert!(allowed("answer", &v, 3, false).is_ok());
        assert!(allowed("command", &v, 4, false).is_err());
        assert!(allowed("command", &v, 1, true).is_ok());
        assert!(allowed("chain", &json!({ "action": "approve" }), 2, false).is_err());
        assert!(allowed("chain", &json!({ "action": "skip" }), 2, false).is_ok());
        let act = |a: &str, level| allowed("process", &json!({ "action": a }), level, false).is_ok();
        assert!(allowed("embed", &v, 1, true).is_err() && allowed("embed", &v, 2, false).is_ok());
        assert!(act("read", 1) && !act("start", 1));
        assert!(act("start", 2) && !act("answer", 2));
        assert!(act("answer", 3) && !act("stop", 4));
        assert_eq!(allowed("invoke", &v, 4, true), Err(Refusal::Bad("geste inconnu")));
    }
}
