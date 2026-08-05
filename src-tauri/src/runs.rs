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
use crate::services::{start_of, Kind, Service, Start, Supervisor};

/// Le préfixe qui distingue une exécution d'un service déclaré.
///
/// Ils partagent l'espace de clés du superviseur — `projet:identifiant` — et
/// rien n'empêcherait un `services.json` d'appeler un service `build`. Le
/// préfixe garantit qu'une exécution ne prendra jamais la place d'un service,
/// ni l'inverse.
const MARK: &str = "run-";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Launched {
    /// À passer à `service_logs` et `service_stop` : c'est la même clé.
    pub id: String,
    pub name: String,
}

/// Lance une commande et rend de quoi la suivre.
///
/// L'identifiant est horodaté plutôt que tiré au sort : deux exécutions du même
/// build doivent coexister, et un identifiant lisible se retrouve dans un
/// journal sans table de correspondance.
#[tauri::command]
pub async fn run_start(
    app: AppHandle,
    project_id: String,
    name: String,
    command: String,
    dir: Option<String>,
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
    tauri::async_runtime::spawn_blocking(move || {
        let store = handle.state::<SharedStore>();
        let sup = handle.state::<Supervisor>();
        match start_of(&handle, &store, &sup, &project_id, service) {
            Ok(Start::Started) => {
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


