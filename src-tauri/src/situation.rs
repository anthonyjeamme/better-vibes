//! La **Situation** : ce qui est vrai maintenant.
//!
//! Charte §3. Ce n'est pas de la mémoire — ça ne se stocke pas, ça se dérive
//! des fichiers de tâches et du superviseur. Donc jamais périmé, jamais à
//! curer, jamais en contradiction avec la réalité.
//!
//! Un seul constructeur, deux usages : l'afficher dans le panneau technique, et
//! l'injecter en tête de tour. **C'est le même texte** — ce que tu lis à
//! l'écran est exactement ce que l'agent recevra.

use tauri::{AppHandle, Manager};

use crate::projects::SharedStore;
use crate::services::Supervisor;

/// Combien de tâches ouvertes on nomme avant de renvoyer au dossier.
///
/// Le bloc part dans **chaque** tour : au-delà, il coûterait plus qu'il ne
/// rapporte, et une liste qu'on ne lit plus ne sert personne.
const MAX_TASKS: usize = 12;

/// Assemble le bloc de situation. Court par construction : il part dans chaque
/// tour, pas dans un rapport.
pub fn build(app: &AppHandle, project_id: &str) -> String {
    let store = app.state::<SharedStore>();
    let mut out = String::new();

    // --- où l'on est
    //
    // Sans ce repère, l'agent répond comme un chat hermétique : il redemande de
    // quel projet on parle et ignore le vocabulaire de l'outil dans lequel il
    // tourne. Quatre lignes suffisent à le mettre dans le bain.
    if let Some(p) = store.lock().unwrap().get(project_id) {
        out.push_str(&format!(
            "Tu réponds depuis better-vibes, le poste de travail du projet « {} » ({}).\n\
             better-vibes tient les tâches, les captures, les services, les notes et les\n\
             domaines de ce projet : quand on dit « la tâche », « le service » ou « les\n\
             notes », c'est de ça qu'il s'agit. Le travail vit dans des fichiers du dépôt,\n\
             sous .better-vibes/.\n\n",
            p.name,
            p.path.display()
        ));
    }

    // Ce qui est vrai maintenant, dérivé à l'instant. Séparé du repère au-dessus
    // pour pouvoir dire honnêtement « rien en cours » quand c'est le cas.
    let mut state = String::new();

    // --- tâches
    //
    // **Des identifiants, pas des compteurs.** « En attente : 3 » ne dit pas
    // quoi : pour agir, il faut aller lire `tasks/` soi-même, ce qui est un
    // aller-retour de plus à chaque tour. Une ligne par tâche ouverte coûte
    // moins cher que la recherche qu'elle évite.
    {
        use crate::tasks::TaskState::*;

        let tasks = crate::tasks::list_of(&store, project_id);
        // Les tâches closes n'ont rien à faire là : elles ne demandent rien.
        // L'ordre est celui de l'urgence, pas celui du fichier.
        let rank = |t: &crate::tasks::Task| match t.state {
            EnCours => 0,
            Bloquee => 1,
            AValider => 2,
            EnAttente => 3,
            Terminee | Echouee => 9,
        };
        let mut open: Vec<&crate::tasks::Task> = tasks.iter().filter(|t| rank(t) < 9).collect();
        open.sort_by_key(|t| rank(t));

        if !open.is_empty() {
            state.push_str(
                "Tâches ouvertes — n'écris jamais un fichier de tâche à la main,\n\
                 les outils task_* tiennent le format et le vocabulaire d'états :\n",
            );
            for t in open.iter().take(MAX_TASKS) {
                let title: String = t.title.chars().take(70).collect();
                state.push_str(&format!("  {:<10} {}  {}\n", t.state.as_str(), t.id, title));
            }
            if open.len() > MAX_TASKS {
                state.push_str(&format!(
                    "  … et {} autres — la liste complète est dans .better-vibes/tasks/\n",
                    open.len() - MAX_TASKS
                ));
            }
        }
    }

    // --- services
    if let Ok(services) = crate::services::services_read(store.clone(), project_id.to_string()) {
        if !services.is_empty() {
            let sup = app.state::<Supervisor>();
            let status = crate::services::status_of(&sup, project_id, services.clone());
            let line: Vec<String> = services
                .iter()
                .zip(status.iter())
                .map(|(s, st)| {
                    let state = if !st.running {
                        "arrêté".to_string()
                    } else if st.ready == Some(false) {
                        "démarrage".to_string()
                    } else {
                        match s.port.or(st.detected_port) {
                            Some(p) => format!("prêt :{p}"),
                            None => "lancé".to_string(),
                        }
                    };
                    // L'identifiant est là parce que c'est lui qui sert à
                    // appeler `service_start` : sans, l'agent doit relister
                    // pour le retrouver.
                    format!("{} [{}] {}", s.name, s.id, state)
                })
                .collect();
            state.push_str(&format!("Services : {}\n", line.join(" · ")));
            // La règle, dite là où elle sera lue. La description de l'outil ne
            // suffit pas : elle n'arrive sous les yeux qu'une fois l'outil
            // envisagé, alors que le réflexe « pnpm dev dans un shell » se
            // déclenche bien avant.
            state.push_str(
                "Tu ne lances aucun de ces services toi-même : passe par service_start.\n\
                 C'est le seul endroit qui sache ce qui tourne déjà — une commande shell\n\
                 qui lance un service déclaré est refusée.\n",
            );
        }
    }

    // --- captures non traitées
    if let Ok(captures) = crate::captures::captures_list(store.clone(), project_id.to_string()) {
        if !captures.is_empty() {
            state.push_str(&format!("Captures non triées : {}\n", captures.len()));
        }
    }

    if state.is_empty() {
        state.push_str("Rien en cours.\n");
    }
    out.push_str("Situation :\n");
    out.push_str(&state);

    // --- notes du projet
    //
    // On donne **le chemin, pas le contenu**. Injecter le fichier à chaque tour
    // le tronquait dès qu'il grossissait, coûtait des jetons même quand il
    // n'était pas utile, et le figeait à l'instant de l'envoi. Un agent sait
    // lire un fichier : il vaut mieux lui dire où il est.
    if let Ok(notes) = crate::notes::read_notes(store.clone(), project_id.to_string()) {
        if !notes.trim().is_empty() {
            out.push_str(
                "\nNotes en vrac de l'utilisateur : .better-vibes/notes.md — idées, bugs,\n\
                 envies. Va les lire quand la question s'y rapporte, ne les devine pas.\n",
            );
        }
    }

    out
}

/// **`async` obligatoire.** La situation interroge l'état réel des services,
/// donc ouvre une connexion par port. Sur le fil principal, c'est un gel.
#[tauri::command]
pub async fn situation(app: AppHandle, project_id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || build(&app, &project_id))
        .await
        .map_err(|e| format!("situation interrompue : {e}"))
}
