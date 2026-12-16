//! Le tunnel : la porte du poste (`gate.rs`) joignable de dehors, sans ouvrir
//! de port sur la box.
//!
//! **cloudflared** ouvre depuis le poste une connexion sortante vers
//! Cloudflare ; ce qui arrive à l'adresse du tunnel redescend par elle jusqu'à
//! la porte, sur `127.0.0.1`. Rien n'écoute sur le réseau de la maison.
//!
//! **Le programme** n'est pas livré avec l'application : on le télécharge une
//! fois, à une version **fixée ici**, et on vérifie son empreinte avant de
//! l'exécuter — celle que publie Cloudflare pour cette version. Une autre
//! empreinte : on n'exécute rien.
//!
//! **Deux façons de tourner :**
//!
//! - **nommé** (le cas normal) : un tunnel à ce poste, créé pour lui par la
//!   fonction `tunnel` (`supabase/functions/tunnel`), joignable à
//!   `tunnel-<id>.bettervibes.app`. Le pont nous en donne le jeton ;
//! - **éphémère** (essais seulement, réglage `tunnelMode` = `quick`) : un
//!   « quick tunnel » de Cloudflare, sans compte, à une adresse
//!   `*.trycloudflare.com` qui change à chaque lancement.
//!
//! Dans les deux cas, cloudflared n'envoie qu'à la porte : jamais au lien
//! (`link.rs`), jamais au serveur MCP.
//!
//! **Il ne survit pas au service.** Il est relancé s'il tombe, avec un délai
//! qui s'allonge, et arrêté à la sortie (`stop`).

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::held::held;

/// La version de cloudflared qu'on exécute, et rien d'autre.
const VERSION: &str = "2026.12.0";

/// Le fichier publié pour cette plateforme, s'il est archivé, et l'empreinte
/// SHA-256 **du programme** (celle des notes de version de Cloudflare).
#[cfg(target_os = "windows")]
const ASSET: Option<(&str, bool, &str)> = Some((
    "cloudflared-windows-amd64.exe",
    false,
    "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba",
));
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const ASSET: Option<(&str, bool, &str)> = Some((
    "cloudflared-darwin-arm64.tgz",
    true,
    "95b34a85e06aa1d11e3b62fc305fa41078f33db0774f9c6ef5a298f52b1ba9dc",
));
#[cfg(not(any(target_os = "windows", all(target_os = "macos", target_arch = "aarch64"))))]
const ASSET: Option<(&str, bool, &str)> = None;

/// Un programme de cette taille, au plus : au-delà, ce n'est pas lui.
const DOWNLOAD_MAX: u64 = 200 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `""` arrêté, `named` ou `quick`.
    pub mode: String,
    /// L'adresse publique, sans `https://`.
    pub host: String,
    /// Cloudflare a accepté au moins une connexion du tunnel.
    pub connected: bool,
    /// La dernière erreur, pour la dire.
    pub error: String,
}

#[derive(Default)]
struct State {
    status: Status,
    child: Option<Child>,
    /// Change à chaque démarrage ou arrêt : un superviseur d'avant s'arrête
    /// de lui-même en voyant qu'il n'est plus le bon.
    generation: u64,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_file(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    Some(hex(ring::digest::digest(&ring::digest::SHA256, &bytes).as_ref()))
}

fn binary_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?.join("bin");
    let _ = std::fs::create_dir_all(&dir);
    let ext = if cfg!(windows) { ".exe" } else { "" };
    Some(dir.join(format!("cloudflared-{VERSION}{ext}")))
}

/// Le programme, téléchargé s'il manque, **vérifié à chaque fois**.
fn ensure_binary(app: &AppHandle) -> Result<PathBuf, String> {
    let (asset, archived, sha) = ASSET.ok_or("tunnel : plateforme non prise en charge")?;
    let path = binary_path(app).ok_or("tunnel : dossier de données introuvable")?;
    if path.is_file() && sha256_file(&path).as_deref() == Some(sha) {
        return Ok(path);
    }
    let url = format!("https://github.com/cloudflare/cloudflared/releases/download/{VERSION}/{asset}");
    log::info!("[tunnel] téléchargement de cloudflared {VERSION}");
    let resp = ureq::get(&url).call().map_err(|e| format!("tunnel : téléchargement : {e}"))?;
    let mut bytes = Vec::new();
    resp.into_body()
        .into_reader()
        .take(DOWNLOAD_MAX + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("tunnel : téléchargement : {e}"))?;
    if bytes.len() as u64 > DOWNLOAD_MAX {
        return Err("tunnel : fichier trop gros".into());
    }
    let dir = path.parent().ok_or("tunnel : dossier")?.to_path_buf();
    let partial = dir.join(format!("{asset}.part"));
    std::fs::write(&partial, &bytes).map_err(|e| format!("tunnel : {e}"))?;
    let candidate = if archived {
        // `tar` est là sur macOS comme sur Windows 10 et plus.
        let out = dir.join("extract");
        let _ = std::fs::remove_dir_all(&out);
        std::fs::create_dir_all(&out).map_err(|e| format!("tunnel : {e}"))?;
        let ok = Command::new("tar")
            .arg("-xzf")
            .arg(&partial)
            .arg("-C")
            .arg(&out)
            .status()
            .map_err(|e| format!("tunnel : tar : {e}"))?
            .success();
        let _ = std::fs::remove_file(&partial);
        if !ok {
            return Err("tunnel : archive illisible".into());
        }
        out.join("cloudflared")
    } else {
        partial
    };
    if sha256_file(&candidate).as_deref() != Some(sha) {
        let _ = std::fs::remove_file(&candidate);
        return Err("tunnel : empreinte inattendue, rien n'est exécuté".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&candidate, std::fs::Permissions::from_mode(0o755));
    }
    std::fs::rename(&candidate, &path).map_err(|e| format!("tunnel : {e}"))?;
    Ok(path)
}

/// L'adresse d'un quick tunnel, dans ce que cloudflared écrit au démarrage.
pub fn quick_host(line: &str) -> Option<String> {
    let start = line.find("https://")? + "https://".len();
    let rest = &line[start..];
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '.'))
        .unwrap_or(rest.len());
    let host = &rest[..end];
    (host.ends_with(".trycloudflare.com") && host != "api.trycloudflare.com").then(|| host.to_string())
}

fn command(bin: &Path, token: Option<&str>, port: u16) -> Command {
    let mut c = Command::new(bin);
    c.arg("tunnel").arg("--no-autoupdate");
    // Que la porte, sur la boucle locale.
    c.arg("--url").arg(format!("http://127.0.0.1:{port}"));
    if let Some(t) = token {
        // Le jeton par l'environnement, pas sur la ligne de commande : la
        // liste des processus est lisible par d'autres.
        c.arg("run");
        c.env("TUNNEL_TOKEN", t);
    }
    c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

/// Lance (ou relance) le tunnel. `token` : un tunnel nommé ; sans : éphémère.
fn start(app: &AppHandle, token: Option<String>, host: String) -> Result<(), String> {
    let port = crate::gate::port();
    if port == 0 {
        return Err("tunnel : la porte n'écoute pas".into());
    }
    let bin = ensure_binary(app)?;
    let generation = {
        let mut s = held(state());
        if let Some(mut child) = s.child.take() {
            let _ = child.kill();
        }
        s.generation += 1;
        s.status = Status {
            mode: if token.is_some() { "named".into() } else { "quick".into() },
            host,
            connected: false,
            error: String::new(),
        };
        s.generation
    };
    std::thread::spawn(move || {
        let mut delay = Duration::from_secs(2);
        loop {
            if held(state()).generation != generation {
                return;
            }
            let spawned = command(&bin, token.as_deref(), port).spawn();
            let mut child = match spawned {
                Ok(c) => c,
                Err(e) => {
                    held(state()).status.error = format!("cloudflared : {e}");
                    std::thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(60));
                    continue;
                }
            };
            let stderr = child.stderr.take();
            {
                let mut s = held(state());
                if s.generation != generation {
                    let _ = child.kill();
                    return;
                }
                s.child = Some(child);
            }
            if let Some(err) = stderr {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    let mut s = held(state());
                    if s.generation != generation {
                        break;
                    }
                    if s.status.mode == "quick" {
                        if let Some(h) = quick_host(&line) {
                            s.status.host = h;
                        }
                    }
                    if line.contains("Registered tunnel connection") {
                        if !s.status.connected {
                            log::info!("[tunnel] relié ({})", s.status.host);
                        }
                        s.status.connected = true;
                        s.status.error.clear();
                        delay = Duration::from_secs(2);
                    }
                    if line.contains(" ERR ") {
                        s.status.error = line.chars().take(300).collect();
                    }
                }
            }
            // cloudflared est sorti.
            {
                let mut s = held(state());
                if s.generation != generation {
                    return;
                }
                if let Some(mut c) = s.child.take() {
                    let _ = c.wait();
                }
                s.status.connected = false;
                if s.status.mode == "quick" {
                    // Un autre lancement, une autre adresse.
                    s.status.host.clear();
                }
            }
            log::warn!("[tunnel] cloudflared s'est arrêté ; relance dans {delay:?}");
            std::thread::sleep(delay);
            delay = (delay * 2).min(Duration::from_secs(60));
        }
    });
    Ok(())
}

/// Arrête le tunnel. Appelé aussi à la sortie de l'application.
pub fn stop() {
    let mut s = held(state());
    s.generation += 1;
    if let Some(mut child) = s.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    s.status = Status::default();
}

/// Démarre le tunnel nommé de ce poste (jeton et adresse donnés par la
/// fonction `tunnel`), ou un tunnel éphémère sans jeton. Ne relance pas ce
/// qui tourne déjà de la même façon.
#[tauri::command(async)]
pub fn tunnel_start(app: AppHandle, token: Option<String>, host: Option<String>) -> Result<Status, String> {
    let mode = if token.is_some() { "named" } else { "quick" };
    let host = host.unwrap_or_default();
    {
        let s = held(state());
        if s.child.is_some() && s.status.mode == mode && (mode == "quick" || s.status.host == host) {
            return Ok(s.status.clone());
        }
    }
    if let Err(e) = start(&app, token, host) {
        log::warn!("[tunnel] {e}");
        held(state()).status.error = e.clone();
        return Err(e);
    }
    Ok(held(state()).status.clone())
}

#[tauri::command(async)]
pub fn tunnel_stop() {
    stop();
}

#[tauri::command(async)]
pub fn tunnel_status() -> Status {
    held(state()).status.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn l_adresse_d_un_quick_tunnel_se_lit_dans_le_journal() {
        let line = "2026-12-16T10:00:00Z INF |  https://plain-words-like-these.trycloudflare.com                 |";
        assert_eq!(quick_host(line).as_deref(), Some("plain-words-like-these.trycloudflare.com"));
        assert_eq!(quick_host("INF Requesting new quick Tunnel on trycloudflare.com..."), None);
        assert_eq!(quick_host("see https://api.trycloudflare.com/tunnel"), None);
        assert_eq!(quick_host("https://evil.example.com/x.trycloudflare.com"), None);
    }

    #[test]
    fn le_jeton_ne_passe_pas_sur_la_ligne_de_commande() {
        let c = command(Path::new("cloudflared"), Some("secret-token"), 1234);
        let args: Vec<String> = c.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(!args.iter().any(|a| a.contains("secret-token")));
        assert!(args.contains(&"http://127.0.0.1:1234".to_string()));
    }
}
