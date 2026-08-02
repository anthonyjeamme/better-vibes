//! The **Situation**: what is true now.
//!
//! Charter §3. This is not memory — it isn't stored, it's derived from the task
//! files and the supervisor. So never stale, never to be weeded, never in
//! contradiction with reality.
//!
//! One builder, two uses: showing it in the technical panel, and injecting it
//! at the head of a turn. **It is the same text** — what you read on screen is
//! exactly what the agent will receive.

use tauri::{AppHandle, Manager};

use crate::projects::SharedStore;
use crate::services::Supervisor;

/// How many open tasks we name before pointing at the folder.
///
/// The block goes out in **every** turn: past that it would cost more than it
/// returns, and a list nobody reads any more serves no one.
const MAX_TASKS: usize = 12;

/// Assembles the situation block. Short by construction: it goes out in every
/// turn, not in a report.
pub fn build(app: &AppHandle, project_id: &str) -> String {
    let store = app.state::<SharedStore>();
    let mut out = String::new();

    // --- where we are
    //
    // Without this marker, the agent answers like a hermetic chat: it asks
    // again which project we're talking about and ignores the vocabulary of the
    // tool it runs in. Four lines are enough to bring it in.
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

    // What is true now, derived on the spot. Kept apart from the marker above so
    // we can honestly say “nothing in progress” when that's the case.
    let mut state = String::new();

    // --- tasks
    //
    // **Identifiers, not counters.** “Waiting: 3” doesn't say which: to act you
    // have to go and read `tasks/` yourself, which is one more round trip every
    // turn. One line per open task costs less than the search it avoids.
    {
        use crate::tasks::TaskState::*;

        let tasks = crate::tasks::list_of(&store, project_id);
        // Closed tasks have no business here: they ask for nothing. The order is
        // urgency's, not the file's.
        let rank = |t: &crate::tasks::Task| match t.state {
            EnCours => 0,
            Bloquee => 1,
            AValider => 2,
            EnAttente => 3,
            Terminee | Echouee => 9,
        };
        let mut open: Vec<&crate::tasks::Task> = tasks.iter().filter(|t| rank(t) < 9).collect();
        open.sort_by_key(|t| rank(t));

        // The project doesn't open its tasks: we don't mention them. Announcing
        // them without giving the tools would be the worst of both — the agent
        // would know they exist and have no way to touch them.
        if !open.is_empty() && crate::mcp::tasks_enabled(app, project_id) {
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

    // --- domains
    //
    // The vocabulary before what uses it: without this list, `task_create` asks
    // for a choice from a set the agent doesn't know, and an invented domain is
    // thrown away on write anyway.
    if let Ok(domains) = crate::domains::domains_read(store.clone(), project_id.to_string()) {
        if !domains.is_empty() {
            state.push_str("\nZones de ce projet, à donner en `domain` quand tu crées une tâche :\n");
            for d in &domains {
                let note: String = d.note.chars().take(90).collect();
                state.push_str(&format!("  {:<12} {}\n", d.id, note));
            }
            state.push_str(
                "Plusieurs sont normaux, et n'est pas une raison de scinder la tâche.\n\
                 Aucun si tu ne sais pas — mieux vaut vide que faux.\n",
            );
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
                    // A task doesn't describe itself like a server: it isn't
                    // “stopped”, it has finished — and its code says whether
                    // that ended well or badly.
                    let task = s.kind.finishes();
                    let state = if st.running {
                        if task {
                            "en cours".to_string()
                        } else if st.ready == Some(false) {
                            "démarrage".to_string()
                        } else {
                            match st.detected_port.or(s.port) {
                                Some(p) => format!("prêt :{p}"),
                                None => "lancé".to_string(),
                            }
                        }
                    } else if task {
                        match st.last_exit {
                            Some(0) => "réussie".to_string(),
                            Some(c) => format!("échouée ({c})"),
                            None => "jamais lancée".to_string(),
                        }
                    } else {
                        "arrêté".to_string()
                    };
                    // The identifier is here because it's what `service_start`
                    // is called with: without it, the agent has to list again
                    // to find it.
                    let what = if task { "tâche" } else { "service" };
                    format!("{} [{}] {what} {state}", s.name, s.id)
                })
                .collect();
            state.push_str(&format!("Services : {}\n", line.join(" · ")));
            // The rule, stated where it will be read. The tool's description
            // isn't enough: it only comes into view once the tool is being
            // considered, whereas the “pnpm dev in a shell” reflex fires well
            // before that.
            state.push_str(
                "Tu ne lances aucun de ces services toi-même : passe par service_start.\n\
                 C'est le seul endroit qui sache ce qui tourne déjà — une commande shell\n\
                 qui lance un service déclaré est refusée.\n",
            );
        }
    }

    // --- unsorted captures
    if let Ok(captures) = crate::captures::captures_list(store.clone(), project_id.to_string()) {
        if !captures.is_empty() {
            state.push_str(&format!("Captures non triées : {}\n", captures.len()));
        }
    }

    // --- the arbiter
    //
    // Some decisions aren't taken in front of the screen where they come up. A
    // two-person project often has **one** technical arbiter, and someone else —
    // a product owner, say — can perfectly well drive an agent all day without
    // ever having to settle a data schema or a library choice.
    //
    // The instruction already existed, but only in the touch-up prompt
    // (`fixPrompt`): it said to stop at architecture. What was missing is **who
    // it is addressed to** — the agent stopped and asked the person present, who
    // isn't necessarily the one who decides.
    //
    // Declared at project level, so versioned: the rule is the same for
    // everyone, including the arbiter themselves, for whom it simply has no
    // effect. We don't try to know who is typing.
    {
        let settings = crate::settings::settings_read(store.clone(), project_id.to_string());
        if let Some(who) = settings.get("arbiter").map(|s| s.trim()).filter(|s| !s.is_empty()) {
            // The channel depends on what's open. Asking an agent without the
            // tool for a task would be an impossible instruction — and nothing
            // wears trust down faster than an order you can't follow.
            let how = if crate::mcp::tasks_enabled(app, project_id) {
                "Tu t'arrêtes, et tu ouvres une tâche en `bloquee` avec `task_create` puis\n\
                 `task_set_state`, contenant ce qui coince et ce que tu ferais. Elle vit\n\
                 dans le dépôt : c'est par là qu'elle arrivera sous ses yeux."
            } else {
                "Tu t'arrêtes, et tu écris ce qui coince et ce que tu ferais, pour que ce\n\
                 soit transmissible tel quel."
            };
            state.push_str(&format!(
                "\nArbitre technique de ce projet : {who}.\n\
                 Les décisions structurelles — architecture, dépendances, schéma de\n\
                 données, choix de bibliothèque, découpage des domaines — ne se prennent\n\
                 pas dans cette conversation. {how}\n\
                 Ce n'est pas un échec et ce n'est pas une permission qu'on te retire :\n\
                 c'est la bonne réponse quand la question dépasse ce qu'on t'a demandé.\n"
            ));
        }
    }

    if state.is_empty() {
        state.push_str("Rien en cours.\n");
    }
    out.push_str("Situation :\n");
    out.push_str(&state);

    // --- project notes
    //
    // We give **the path, not the content**. Injecting the file every turn
    // truncated it as soon as it grew, cost tokens even when it wasn't useful,
    // and froze it at the moment of sending. An agent can read a file: better to
    // tell it where the file is.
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

/// **`async` is mandatory.** The situation queries the real state of services,
/// so it opens one connection per port. On the main thread, that's a freeze.
#[tauri::command]
pub async fn situation(app: AppHandle, project_id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || build(&app, &project_id))
        .await
        .map_err(|e| format!("situation interrompue : {e}"))
}
