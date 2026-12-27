//! Une page vivante posée dans une conversation : **ce dont elle dépend est-il là ?**
//!
//! L'agent écrit un bloc `embed` dans son message (`src/lib/embed.ts`) ; l'écran
//! demande ici l'état de chaque dépendance avant de montrer la page. Rien n'est
//! lancé par ce module : lancer, c'est `service_start` ou `run_start`, les deux
//! mêmes portes que partout ailleurs. Voir `docs/embeds.md`.

use std::net::{IpAddr, SocketAddr, TcpStream, UdpSocket};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::projects::SharedStore;
use crate::services::{self, Kind, Service, Supervisor};

/// Une dépendance. Une seule des trois premières formes à la fois ; un port seul
/// désigne un serveur que nous n'avons pas lancé et ne saurions pas lancer.
#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Need {
    /// Un identifiant de `services.json`.
    pub service: Option<String>,
    /// Une exécution connue du superviseur (le serveur d'une tâche de process).
    pub run: Option<String>,
    /// Une commande de circonstance : le serveur d'un worktree, par exemple.
    pub command: Option<String>,
    pub dir: String,
    pub port: Option<u16>,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeedState {
    pub name: String,
    /// `ready`, `starting`, `down`, ou `missing` : pas déclaré dans ce projet.
    pub state: &'static str,
    /// Le port répond, mais ce n'est pas nous qui l'avons lancé.
    pub foreign: bool,
    pub url: Option<String>,
    /// L'adresse sur le réseau local, si le serveur y écoute. Demandée par le
    /// téléphone seulement.
    pub lan: Option<String>,
    /// La commande que le bouton lancera : elle se lit avant de cliquer.
    pub command: String,
    pub code: Option<i32>,
    /// Les dernières lignes d'un lancement qui a échoué.
    pub tail: Vec<String>,
}

/// L'adresse de ce poste sur son réseau. Un socket UDP « connecté » n'envoie
/// rien : il demande seulement au système par où il sortirait.
fn lan_ip() -> Option<IpAddr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

fn lan_url(port: u16) -> Option<String> {
    let ip = lan_ip()?;
    TcpStream::connect_timeout(&SocketAddr::new(ip, port), Duration::from_millis(200)).ok()?;
    Some(format!("http://{ip}:{port}"))
}

fn state_of(app: &AppHandle, project_id: &str, need: Need, lan: bool) -> Result<NeedState, String> {
    let sup = app.state::<Supervisor>();
    let mut out = NeedState {
        name: need.name.clone(),
        state: "down",
        foreign: false,
        url: None,
        lan: None,
        command: String::new(),
        code: None,
        tail: Vec::new(),
    };

    // Ce qu'on interroge : le service déclaré, ou un service de circonstance
    // autour de l'exécution qui correspond.
    let service = if let Some(id) = &need.service {
        let store = app.state::<SharedStore>();
        match services::read(&store, project_id)?.into_iter().find(|s| &s.id == id) {
            Some(s) => s,
            None => {
                out.name = id.clone();
                out.state = "missing";
                return Ok(out);
            }
        }
    } else {
        let command = need.command.clone().unwrap_or_default();
        let id = need
            .run
            .clone()
            .or_else(|| crate::runs::latest_of(&sup, project_id, &command, &need.dir))
            .unwrap_or_default();
        Service {
            id,
            name: command.clone(),
            dir: need.dir.clone(),
            command,
            port: need.port,
            description: String::new(),
            kind: Kind::Service,
            locks: Vec::new(),
        }
    };
    if out.name.is_empty() {
        out.name = service.name.clone();
    }
    out.command = service.command.clone();

    let st = services::status_of(&sup, project_id, vec![service.clone()]).remove(0);
    let port = st.detected_port.or(service.port);
    out.code = st.last_exit;
    if service.kind.finishes() {
        // Un build : sa réussite est son code de sortie, il n'a pas d'adresse.
        out.state = match (st.running, st.last_exit) {
            (true, _) => "starting",
            (_, Some(0)) => "ready",
            _ => "down",
        };
    } else if st.running {
        out.state = if st.ready == Some(false) { "starting" } else { "ready" };
        out.url = services::url_of(&service, st.detected_port);
    } else if service.port.is_some_and(services::port_answers) {
        // Lancé d'un terminal, ou un autre programme : on ne sait pas lequel,
        // et l'écran le dit.
        out.state = "ready";
        out.foreign = true;
        out.url = services::url_of(&service, None);
    }

    if out.state == "down" && out.code.is_some_and(|c| c != 0) {
        let all = services::service_logs(sup, project_id.to_string(), service.id.clone());
        out.tail = all[all.len().saturating_sub(6)..].to_vec();
    }
    if lan && out.state == "ready" && out.url.is_some() {
        out.lan = port.and_then(lan_url);
    }
    Ok(out)
}

/// L'état de chaque dépendance, dans l'ordre demandé.
#[tauri::command]
pub async fn embed_state(
    app: AppHandle,
    project_id: String,
    needs: Vec<Need>,
    lan: Option<bool>,
) -> Result<Vec<NeedState>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        needs
            .into_iter()
            .map(|n| state_of(&app, &project_id, n, lan.unwrap_or(false)))
            .collect()
    })
    .await
    .map_err(|e| format!("lecture interrompue : {e}"))?
}
