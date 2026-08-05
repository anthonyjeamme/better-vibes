//! Une commande longue, lancée par l'agent, **que l'atelier possède**.
//!
//! Le trou qu'elle bouche : un `Read` ou un `Grep` vit et meurt dans son appel
//! d'outil, et le fil le montre très bien. Un `npm install`, un build, une
//! publication, non — ils durent des minutes et **survivent à l'appel qui les a
//! lancés**. L'agent détache, l'appel se termine, le fil affiche « terminé », et
//! le travail continue sans que rien à l'écran ne le dise. Si la connexion tombe
//! entre-temps, personne ne l'apprend jamais.
//!
//! **Ce n'est pas un service, et c'est presque un service.** Un service est
//! déclaré dans `services.json`, il tient un port, on le démarre et on l'arrête.
//! Une exécution est passagère, anonyme, et se termine d'elle-même. Mais tout ce
//! qu'il faut pour la tenir — un enfant, sa sortie gardée après la mort, son
//! code de retour, le Job Object qui l'empêche de survivre à l'application —
//! est déjà dans le superviseur.
//!
//! Alors on ne construit pas un second mécanisme : on lui donne un `Service`
//! **de circonstance**, qui n'est écrit nulle part. `Kind::Build` parce que la
//! seule question que la mécanique pose est « est-ce que ça se termine ? », et
//! la réponse est oui. Aucun verrou : ce que l'agent lance ad hoc ne prétend
//! posséder aucune ressource — il ne peut donc bloquer aucun service déclaré,
//! ce qui serait la pire des surprises.
//!
//! Conséquence heureuse : la sortie se relit par `service_logs`, la barre du bas
//! l'affiche sans une ligne de plus, et l'arrêt passe par `service_stop`. Une
//! exécution est un onglet comme les autres.

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::projects::SharedStore;
use crate::services::{start_of, wait_ready, Kind, Ready, Service, Start, Supervisor};

/// Le préfixe qui distingue une exécution d'un service déclaré.
///
/// Ils partagent l'espace de clés du superviseur — `projet:identifiant` — et
/// rien n'empêcherait un `services.json` d'appeler un service `build`. Le
/// préfixe garantit qu'une exécution ne prendra jamais la place d'un service,
/// ni l'inverse.
const MARK: &str = "run-";

/// Cet identifiant désigne-t-il une exécution plutôt qu'un service déclaré ?
///
/// La question se pose partout où un outil vérifie qu'un identifiant existe
/// avant d'agir : une exécution n'est écrite dans aucun `services.json`, donc
/// elle échoue à ce contrôle alors qu'elle est parfaitement vivante dans le
/// superviseur. Le préfixe est la seule chose qui les distingue — autant qu'il
/// se lise ici et pas dans trois `starts_with` recopiés.
pub fn is_run(id: &str) -> bool {
    id.starts_with(MARK)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Launched {
    /// À passer à `service_logs` et `service_stop` : c'est la même clé.
    pub id: String,
    pub name: String,
}

/// Combien de temps on accepte de guetter une exécution.
///
/// Une journée : au-delà, ce n'est plus une commande, c'est un service, et il
/// faut le déclarer. Le dépassement n'annonce **rien** — la commande tourne
/// encore, et dire « terminée » serait le seul mensonge qu'on ne peut pas se
/// permettre ici.
const WATCH_MAX: std::time::Duration = std::time::Duration::from_secs(86_400);

/// Attend la fin, et l'annonce **avec son verdict**.
///
/// Un fil séparé, parce qu'attendre est tout ce que ça fait. `service://ended`
/// existe déjà mais se déclenche à la fermeture du tuyau, sans code de sortie —
/// or entre un build réussi et un build raté, le code est la seule chose qui
/// compte, et c'est ce qu'on veut lire d'un coup d'œil sans ouvrir le journal.
///
/// `wait_ready` sait déjà le faire : une exécution est un `Kind::Build`, donc
/// elle se juge sur sa fin. On ne réécrit pas cette attente, on s'en sert.
fn watch(app: &AppHandle, project_id: &str, conversation: &str, service: Service) {
    let app = app.clone();
    let project_id = project_id.to_string();
    let conversation = conversation.to_string();
    std::thread::spawn(move || {
        let sup = app.state::<Supervisor>();
        let verdict = wait_ready(&sup, &project_id, &service, WATCH_MAX);
        let code = match verdict {
            Ready::Done(code) => Some(code),
            // Arrêtée à la main : elle est bien finie, mais aucun code ne la
            // décrit honnêtement. `null` veut dire « on ne sait pas », et c'est
            // exactement l'état.
            Ready::Failed(code) => code,
            // Toujours vivante après une journée : on se retire sans rien dire.
            Ready::Timeout => return,
            Ready::Ready | Ready::Unverifiable => None,
        };
        let _ = app.emit(
            "runs://ended",
            serde_json::json!({
                "projectId": project_id,
                "conversation": conversation,
                "id": service.id,
                "name": service.name,
                "code": code,
            }),
        );
    });
}

/// Lance une commande et rend de quoi la suivre.
///
/// L'identifiant est horodaté plutôt que tiré au sort : deux exécutions du même
/// build doivent coexister, et un identifiant lisible se retrouve dans un
/// journal sans table de correspondance.
///
/// `conversation` est **le fil qui l'a demandée**. Sans lui, une exécution
/// n'appartient à personne : elle passe dans la barre du bas et nulle part
/// ailleurs, alors que ce qu'on veut relire six messages plus tard, c'est « à
/// ce moment-là, j'ai lancé ça ». Une conversation est le seul endroit qui
/// garde l'ordre des choses. Facultatif : l'interface peut lancer sans qu'aucun
/// fil ne l'ait demandé.
#[tauri::command]
pub async fn run_start(
    app: AppHandle,
    project_id: String,
    name: String,
    command: String,
    dir: Option<String>,
    conversation: Option<String>,
) -> Result<Launched, String> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Err("commande vide".into());
    }
    // Le nom est ce qu'on lira sur l'onglet : sans lui, une exécution s'annonce
    // par sa ligne de commande entière, et trois onglets se ressemblent.
    let name = if name.trim().is_empty() {
        command.split_whitespace().take(3).collect::<Vec<_>>().join(" ")
    } else {
        name.trim().to_string()
    };

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let id = format!("{MARK}{stamp}");

    let service = Service {
        id: id.clone(),
        name: name.clone(),
        dir: dir.unwrap_or_default(),
        command,
        port: None,
        description: String::new(),
        // Elle se termine : c'est la seule chose que la mécanique demande.
        kind: Kind::Build,
        // **Aucun verrou.** Voir l'en-tête : une exécution ad hoc ne prétend
        // posséder aucune ressource, donc elle ne peut bloquer aucun service.
        locks: Vec::new(),
    };

    let handle = app.clone();
    let conversation = conversation.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let store = handle.state::<SharedStore>();
        let sup = handle.state::<Supervisor>();
        let watched = service.clone();
        match start_of(&handle, &store, &sup, &project_id, service) {
            Ok(Start::Started) => {
                watch(&handle, &project_id, &conversation, watched);
                /* **On prévient l'écran, on ne le laisse pas deviner.**
                 *
                 * C'est l'agent qui lance, pas l'humain : sans cet événement,
                 * la seule façon pour l'interface d'apprendre qu'une commande
                 * tourne serait de sonder le superviseur en boucle — pour un
                 * fait qui arrive trois fois par jour.
                 *
                 * Le projet voyage avec : une fenêtre n'ouvre l'onglet que si
                 * c'est **son** projet, sinon quatre fenêtres afficheraient la
                 * sortie d'un build qui ne les concerne pas. */
                let _ = handle.emit(
                    "runs://started",
                    serde_json::json!({
                        "projectId": project_id,
                        "conversation": conversation,
                        "id": id,
                        "name": name,
                    }),
                );
                Ok(Launched { id, name })
            }
            Ok(other) => Err(format!("lancement refusé : {other:?}")),
            Err(e) => Err(e),
        }
    })
    .await
    .map_err(|e| format!("lancement interrompu : {e}"))?
}


