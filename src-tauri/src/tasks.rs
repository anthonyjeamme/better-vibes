//! Tâches.
//!
//! **Un fichier par tâche**, `.better-vibes/tasks/<id>.md`, dans le repo (§6).
//! Le choix du fichier par tâche n'est pas cosmétique : le jour où plusieurs
//! agents travaillent en parallèle, un fichier unique serait un point de
//! contention garanti. Là, chacun écrit le sien.
//!
//! Format volontairement lisible et éditable à la main :
//!
//! ```md
//! ---
//! id: 20260730-184233
//! title: Corriger le clignotement de la barre de vie
//! state: a_valider
//! created: 2026-07-30T18:42:33
//! updated: 2026-07-30T18:51:02
//! ---
//!
//! ## Demande
//! …
//!
//! ## Rendu
//! …
//!
//! ## À vérifier
//! - [ ] ouvrir l'éditeur, descendre sous 20 % de vie
//! - [x] vérifier que la barre ne clignote plus
//! ```

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const SUB: &str = "tasks";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    EnAttente,
    EnCours,
    AValider,
    Terminee,
    Echouee,
    /// L'agent s'est arrêté de lui-même : trop gros, ou plus compliqué que
    /// prévu. Ce n'est **pas** un échec — c'est une question posée à l'humain,
    /// et elle attend une conversation, pas une relance.
    Bloquee,
}

/// L'horodatage du travail, dans le seul format qu'on écrive.
///
/// Le même que côté interface (`src/lib/stamp.ts`) : trié tel quel comme du
/// texte, en heure locale — c'est celle que l'humain lit. Il y avait deux
/// générateurs et deux formats dans un même en-tête ; il n'y en a plus qu'un
/// de chaque côté de la frontière.
pub fn now_stamp() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

/// L'identifiant d'une tâche : la date réduite à ses chiffres. Elle suffit à
/// distinguer, et elle classe le dossier chronologiquement sans rien de plus.
pub fn new_id() -> String {
    now_stamp().chars().filter(char::is_ascii_digit).collect()
}

impl TaskState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskState::EnAttente => "en_attente",
            TaskState::EnCours => "en_cours",
            TaskState::AValider => "a_valider",
            TaskState::Terminee => "terminee",
            TaskState::Echouee => "echouee",
            TaskState::Bloquee => "bloquee",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "en_cours" => TaskState::EnCours,
            "a_valider" => TaskState::AValider,
            "terminee" => TaskState::Terminee,
            "echouee" => TaskState::Echouee,
            "bloquee" => TaskState::Bloquee,
            _ => TaskState::EnAttente,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub text: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    pub state: TaskState,
    pub created: String,
    pub updated: String,
    /// Ce qui a été demandé, tel quel.
    pub request: String,
    /// Le récapitulatif rendu par l'agent.
    pub result: String,
    /// Ce que l'agent a **vu sans le faire** : un problème à côté, une piste,
    /// une dette aperçue en passant.
    ///
    /// Le troisième temps d'un compte rendu, et celui qui manquait. « Ce qui a
    /// été fait » et « ce qu'il faut vérifier » avaient chacun leur place ;
    /// tout ce qui se remarquait en chemin n'en avait aucune, donc se perdait.
    /// C'est pourtant souvent ce qui a le plus de valeur, parce que personne ne
    /// le retrouvera autrement.
    ///
    /// Vide est normal : la plupart des tâches ne signalent rien.
    #[serde(default)]
    pub notes: String,
    /// Ce qu'il reste à vérifier soi-même.
    pub checks: Vec<Check>,
    /// Le commit qui a clos la tâche. Vide tant qu'elle ne l'est pas.
    /// C'est ce qui rend la clôture consultable : un hash mène au diff.
    #[serde(default)]
    pub commit: String,
    /// Identifiant de la tâche parente. Vide pour une tâche de premier rang.
    ///
    /// Pas d'arbre en mémoire ni de fichier d'index : la parenté est une ligne
    /// dans l'en-tête, et la hiérarchie se reconstruit à la lecture. Un fichier
    /// par tâche reste vrai, et deux agents ne se marchent pas dessus.
    #[serde(default)]
    pub parent: String,
    /// Horodatage de la capture que cette sous-tâche résout. Vide sinon.
    ///
    /// C'est ce lien qui permet de montrer l'avancement **sur la page**, à
    /// l'endroit dont la remarque parlait.
    #[serde(default)]
    pub capture: String,
    /// Chemin relatif de la photo de l'endroit, recopié depuis la capture.
    ///
    /// La tâche portait l'horodatage de la capture et rien d'autre : pour
    /// retrouver l'image il fallait le reformater et espérer tomber sur le bon
    /// nom de fichier — un lien qu'aucun lecteur ne pouvait résoudre. Le chemin
    /// est ici parce qu'il est **connu au moment où on l'écrit**.
    #[serde(default)]
    pub shot: String,
    /// Les zones du produit que cette tâche touche (`domains.json`).
    ///
    /// **Plusieurs, et c'est le point.** Une même retouche ajoute souvent dans
    /// deux endroits à la fois ; un domaine unique obligerait à scinder la
    /// tâche pour satisfaire la comptabilité, alors que la tâche est l'unité
    /// d'**intention**, pas d'empreinte. Voir `docs/ordonnanceur.md`.
    ///
    /// Vide est l'état normal : un projet sans domaines déclarés marche, et une
    /// tâche née avant qu'ils existent reste lisible.
    #[serde(default)]
    pub domain: Vec<String>,
    /// Ce que la tâche **est** : `bug`, `feature`, `chore`. Vide = pas classé.
    ///
    /// Un second axe, et surtout **pas un domaine** : la charte (§3) écarte
    /// explicitement « bugs / features / dette » comme découpage, parce que ça
    /// ne correspond à aucune zone de fichiers et ne peut donc pas servir
    /// d'empreinte. Ça ne doit jamais nourrir l'ordonnanceur. Le domaine dit
    /// *où*, la nature dit *quoi*.
    ///
    /// Le vocabulaire est **fermé et dans le code**, pas configurable : trois
    /// valeurs se lisent d'un coup d'œil, dix redeviennent la taxonomie
    /// auto-entretenue qu'on s'interdit. Et l'absence tient lieu de « autre » —
    /// une case « divers » se remplit toujours de tout.
    #[serde(default)]
    pub nature: String,
}

/// Les seules natures admises. Tout le reste est jeté à l'écriture.
pub const NATURES: [&str; 3] = ["bug", "feature", "chore"];

// ------------------------------------------------------------------ fichier

fn dir(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    let root = store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    Ok(root.join(DIR).join(SUB))
}

fn render(task: &Task) -> String {
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("id: {}\n", task.id));
    out.push_str(&format!("title: {}\n", task.title.replace('\n', " ")));
    out.push_str(&format!("state: {}\n", task.state.as_str()));
    out.push_str(&format!("created: {}\n", task.created));
    out.push_str(&format!("updated: {}\n", task.updated));
    if !task.commit.is_empty() {
        out.push_str(&format!("commit: {}\n", task.commit));
    }
    if !task.parent.is_empty() {
        out.push_str(&format!("parent: {}\n", task.parent));
    }
    if !task.capture.is_empty() {
        out.push_str(&format!("capture: {}\n", task.capture));
    }
    if !task.domain.is_empty() {
        out.push_str(&format!("domain: {}\n", task.domain.join(", ")));
    }
    if !task.nature.is_empty() {
        out.push_str(&format!("nature: {}\n", task.nature));
    }
    out.push_str("---\n\n");

    out.push_str("## Demande\n\n");
    out.push_str(task.request.trim());
    out.push_str("\n\n");

    if !task.result.trim().is_empty() {
        out.push_str("## Rendu\n\n");
        out.push_str(task.result.trim());
        out.push_str("\n\n");
    }

    if !task.notes.trim().is_empty() {
        out.push_str("## À signaler\n\n");
        out.push_str(task.notes.trim());
        out.push_str("\n\n");
    }

    if !task.checks.is_empty() {
        out.push_str("## À vérifier\n\n");
        for c in &task.checks {
            out.push_str(&format!(
                "- [{}] {}\n",
                if c.done { "x" } else { " " },
                c.text.trim()
            ));
        }
        out.push('\n');
    }

    out
}

fn parse(raw: &str) -> Option<Task> {
    let rest = raw.strip_prefix("---")?;
    let end = rest.find("\n---")?;
    let (head, body) = rest.split_at(end);
    let body = body.trim_start_matches("\n---").trim_start();

    let mut id = String::new();
    let mut title = String::new();
    let mut state = TaskState::EnAttente;
    let mut created = String::new();
    let mut updated = String::new();
    let mut commit = String::new();
    let mut parent = String::new();
    let mut capture = String::new();
    let mut shot = String::new();
    let mut domain: Vec<String> = Vec::new();
    let mut nature = String::new();

    for line in head.lines() {
        let Some((k, v)) = line.split_once(": ") else {
            continue;
        };
        let v = v.trim().to_string();
        match k.trim() {
            "id" => id = v,
            "title" => title = v,
            "state" => state = TaskState::parse(&v),
            "created" => created = v,
            "updated" => updated = v,
            "commit" => commit = v,
            "parent" => parent = v,
            "capture" => capture = v,
            "shot" => shot = v,
            "nature" => nature = v,
            "domain" => {
                domain = v
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            }
            _ => {}
        }
    }
    if id.is_empty() {
        return None;
    }

    let section = |name: &str| -> String {
        let marker = format!("## {name}");
        let Some(start) = body.find(&marker) else {
            return String::new();
        };
        let after = &body[start + marker.len()..];
        let end = after.find("\n## ").unwrap_or(after.len());
        after[..end].trim().to_string()
    };

    let checks = section("À vérifier")
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            let done = l.starts_with("- [x]") || l.starts_with("- [X]");
            let open = l.starts_with("- [ ]");
            if !done && !open {
                return None;
            }
            Some(Check {
                text: l[5..].trim().to_string(),
                done,
            })
        })
        .collect();

    Some(Task {
        id,
        title,
        shot,
        state,
        created,
        updated,
        request: section("Demande"),
        result: section("Rendu"),
        notes: section("À signaler"),
        checks,
        commit,
        parent,
        capture,
        domain,
        nature,
    })
}

/// Les tâches ont bougé.
///
/// Elles vivent dans des fichiers, et **plusieurs fenêtres les regardent** :
/// l'atelier, l'aperçu, demain autre chose. Sans ce signal, une tâche créée
/// depuis le navigateur n'apparaissait nulle part ailleurs jusqu'au prochain
/// rechargement — le tableau mentait sans le savoir.
fn notify(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit("tasks://changed", ());
}

fn save(store: &SharedStore, project_id: &str, task: &Task) -> Result<(), String> {
    let dir = dir(store, project_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;
    std::fs::write(dir.join(format!("{}.md", task.id)), render(task))
        .map_err(|e| format!("cannot write: {e}"))
}

fn load(store: &SharedStore, project_id: &str, id: &str) -> Result<Task, String> {
    let path = dir(store, project_id)?.join(format!("{id}.md"));
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("cannot read: {e}"))?;
    parse(&raw).ok_or_else(|| format!("unreadable task: {id}"))
}

// -------------------------------------------------------------- décomposition

/// La consigne de découpe.
///
/// C'est le point le plus critique du système : tout ce qui suit hérite de la
/// qualité de ce découpage. D'où trois règles explicites — une intention par
/// tâche, les rétractations respectées, et surtout **pas les étapes internes
/// d'exécution**, qui transformeraient le tableau en plan d'agent.
const DECOMPOSE_PROMPT: &str = r#"Voici des notes prises en vrac par un développeur pendant qu'il utilisait son produit. Découpe-les en tâches.

Règles impératives :
- **une intention par tâche** : si deux points parlent du même changement, fusionne ; si un point en contient deux, sépare ;
- **respecte les rétractations** : si le texte revient plus loin sur un point (« finalement non », « oublie le 3 », « en fait ça va »), n'en fais PAS une tâche ;
- **n'invente rien** : n'ajoute aucune tâche qui ne soit pas dans le texte, même si elle te semble évidente ou souhaitable ;
- **pas d'étapes d'exécution** : « lire le fichier », « lancer les tests », « modifier le composant » sont ton plan de travail, pas des tâches. Une tâche doit pouvoir être close indépendamment et vouloir dire quelque chose pour l'utilisateur ;
- si un point est trop vague pour être exécuté, garde-le quand même en tâche et dis dans `request` ce qui manque pour pouvoir agir.

`title` : une ligne courte et concrète, à l'infinitif.
`request` : ce qu'il faut savoir pour faire le travail, repris du texte. Vide si le titre suffit.

Réponds UNIQUEMENT avec un bloc ```json, sans aucun texte avant ni après :

```json
{"tasks":[{"title":"Corriger le clignotement de la barre de vie","request":"Se produit sous 20 % de vie, dans le HUD."}]}
```

Les notes :

"#;

#[derive(Debug, Serialize, Deserialize)]
pub struct Proposed {
    pub title: String,
    #[serde(default)]
    pub request: String,
}

#[derive(Deserialize)]
struct ProposedList {
    #[serde(default)]
    tasks: Vec<Proposed>,
}

/// Découpe un texte en vrac en tâches **proposées**. N'écrit rien : c'est
/// l'humain qui promeut (§1).
#[tauri::command]
pub async fn tasks_decompose(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    text: String,
) -> Result<Vec<Proposed>, String> {
    let cwd = {
        let guard = store.lock().unwrap();
        guard
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
            .to_string_lossy()
            .to_string()
    };

    let prompt = format!("{DECOMPOSE_PROMPT}{text}");

    // Pas le modèle le moins cher : découper est un jugement, pas une
    // extraction. C'est l'endroit où la qualité compte le plus.
    let handle = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "découpe",
            &prompt,
            Some("sonnet"),
            std::time::Duration::from_secs(240),
        )
    })
    .await
    .map_err(|e| format!("breakdown interrupted: {e}"))??;

    let start = answer.find('{').ok_or_else(|| {
        format!("unusable answer from the agent:\n{answer}")
    })?;
    let end = answer.rfind('}').unwrap_or(answer.len());
    serde_json::from_str::<ProposedList>(&answer[start..=end])
        .map(|l| l.tasks)
        .map_err(|e| format!("unreadable breakdown ({e}):\n{answer}"))
}

// ----------------------------------------------------------------- commandes

/// **`async`** : un projet qui vit accumule des centaines de fichiers de
/// tâches, tous relus à chaque changement. Ça n'a rien à faire sur le fil
/// principal.
#[tauri::command]
pub async fn tasks_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Task>, String> {
    let dir = dir(&store, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || list_in(&dir))
        .await
        .map_err(|e| format!("reading the tasks was interrupted: {e}"))
}

/// Lecture interne, pour les appelants qui tournent déjà hors du fil principal.
pub fn list_of(store: &SharedStore, project_id: &str) -> Vec<Task> {
    dir(store, project_id).map(|d| list_in(&d)).unwrap_or_default()
}

fn list_in(dir: &std::path::Path) -> Vec<Task> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut out: Vec<Task> = entries
        .filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "md"))
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|raw| parse(&raw))
        .collect();

    // Le plus récemment touché d'abord : c'est ce qu'on regarde.
    out.sort_by(|a, b| b.updated.cmp(&a.updated));
    out
}

#[tauri::command]
pub fn task_create(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    title: String,
    stamp: String,
    id: String,
    request: Option<String>,
    parent: Option<String>,
    capture: Option<String>,
    shot: Option<String>,
) -> Result<Task, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("empty task".into());
    }
    let request = request
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| title.to_string());

    let task = Task {
        id,
        // Un titre court pour la carte, la demande complète en dessous.
        title: title.lines().next().unwrap_or(title).chars().take(120).collect(),
        state: TaskState::EnAttente,
        created: stamp.clone(),
        updated: stamp,
        request,
        result: String::new(),
        notes: String::new(),
        checks: Vec::new(),
        commit: String::new(),
        parent: parent.unwrap_or_default(),
        capture: capture.clone().unwrap_or_default(),
        shot: shot.unwrap_or_default(),
        // Créée depuis l'interface, sans agent dans la boucle : elle attend sa
        // qualification. Voir `docs/ordonnanceur.md`.
        domain: Vec::new(),
        nature: String::new(),
    };
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

// ------------------------------------------------------- lot issu de captures

/// Un titre par remarque, plus un pour le lot — **en un seul appel**.
///
/// Les remarques sont dictées : ce sont des transcriptions brutes, avec
/// hésitations et phrases coupées. Les tronquer à 120 signes donnait des titres
/// comme « Sur le truc de fond, il y a un problème. En fait, c'est des teals »,
/// coupés en plein mot, et quatre tâches nommées « Séance sur ». Une liste de
/// tâches illisible n'est plus une liste de tâches.
const NAME_PROMPT: &str = r#"Voici des remarques prises à la voix par un développeur en regardant une page de son produit.

Rends EXACTEMENT une ligne par élément, dans cet ordre :
- la première ligne : un titre pour le lot entier, à l'infinitif, six mots maximum, qui nomme l'ensemble et pas la première remarque
- puis une ligne par remarque, dans le même ordre : un titre court à l'infinitif, huit mots maximum

Ce sont des transcriptions vocales : tu résumes l'intention, tu ne recopies pas le verbatim. Aucun numéro, aucun tiret, aucun guillemet, aucune ponctuation finale, rien d'autre que les titres, un par ligne.

Exemples de bons titres de lot : "Retouches sur la page Tarifs", "Ajustements du formulaire d'inscription".

Les remarques :
"#;

/// Transforme un lot de captures en **une** tâche et ses sous-tâches.
///
/// Le geste de l'humain est un clic ; la tâche est un sous-produit, pas un
/// formulaire. C'est ce qui permet de garder tout ce qu'une tâche apporte —
/// empreinte, progression, clôture par un commit — sans lui faire payer une
/// once de travail d'organisation.
#[tauri::command]
pub async fn captures_resolve(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    items: Vec<(String, String)>,
    page: String,
    stamp: String,
) -> Result<Vec<Task>, String> {
    if items.is_empty() {
        return Err("no capture to resolve".into());
    }

    let cwd = {
        let guard = store.lock().unwrap();
        guard
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
            .to_string_lossy()
            .to_string()
    };

    // Un titre est un jugement léger : on le demande, mais on ne bloque pas le
    // geste dessus. À défaut, le chemin de la page fait un nom honnête.
    let listing = items
        .iter()
        .map(|(_, text)| format!("- {text}"))
        .collect::<Vec<_>>()
        .join("\n");
    let prompt = format!("{NAME_PROMPT}{listing}\n\nPage : {page}");

    let handle = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "captures",
            &prompt,
            Some("haiku"),
            std::time::Duration::from_secs(45),
        )
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default();

    // Le titrage est un jugement léger : on le demande, on ne bloque pas le
    // geste dessus. Chaque ligne manquante retombe sur son défaut.
    let clean = |l: &str| l.trim().trim_matches('"').trim().to_string();
    let mut lines = answer
        .lines()
        .map(clean)
        .filter(|l| !l.is_empty() && l.chars().count() < 90);

    let named = lines.next().filter(|s| !s.is_empty());
    let child_titles: Vec<String> = lines.collect();

    let title = named.unwrap_or_else(|| {
        let path = page
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .map(|(_, p)| format!("/{p}"))
            .unwrap_or_else(|| "la page".into());
        format!("Retouches sur {path}")
    });

    // L'endroit est connu **ici** : les captures sont encore lisibles. Après la
    // boucle elles seront consommées, et le lien serait perdu.
    let shots: std::collections::HashMap<String, String> =
        crate::captures::captures_list(store.clone(), project_id.clone())
            .unwrap_or_default()
            .into_iter()
            .filter(|c| !c.shot.is_empty())
            .map(|c| (c.stamp, c.shot))
            .collect();

    let base = stamp
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>();

    let parent = Task {
        id: format!("{base}-lot"),
        title,
        state: TaskState::EnAttente,
        created: stamp.clone(),
        updated: stamp.clone(),
        request: format!("{} remarque(s) relevées sur {page}.", items.len()),
        result: String::new(),
        notes: String::new(),
        checks: Vec::new(),
        commit: String::new(),
        parent: String::new(),
        capture: String::new(),
        shot: String::new(),
        domain: Vec::new(),
        nature: String::new(),
    };
    save(&store, &project_id, &parent)?;

    let mut out = vec![parent.clone()];
    for (i, (capture, text)) in items.into_iter().enumerate() {
        let child = Task {
            id: format!("{base}-{i}"),
            // Le résumé quand il est venu, le verbatim tronqué sinon. Le
            // verbatim complet reste dans `request` : rien n'est perdu.
            title: child_titles.get(i).cloned().unwrap_or_else(|| {
                text.lines().next().unwrap_or(&text).chars().take(90).collect()
            }),
            state: TaskState::EnAttente,
            created: stamp.clone(),
            updated: stamp.clone(),
            request: text,
            result: String::new(),
            notes: String::new(),
            checks: Vec::new(),
            commit: String::new(),
            parent: parent.id.clone(),
            shot: shots.get(&capture).cloned().unwrap_or_default(),
            capture,
            // Une remarque dictée sur une page n'a pas d'agent sous la main au
            // moment où elle est dite : elle attend. Voir `docs/ordonnanceur.md`.
            domain: Vec::new(),
            nature: String::new(),
        };
        save(&store, &project_id, &child)?;
        out.push(child);
    }

    notify(&app);
    Ok(out)
}

/// Corrige la nature. L'agent devine, l'humain tranche.
///
/// Hors vocabulaire, on **déclasse** au lieu de refuser : passer une valeur
/// inconnue est la façon la plus simple d'effacer une étiquette fausse.
#[tauri::command]
pub fn task_set_nature(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    nature: String,
) -> Result<Task, String> {
    let mut task = load(&store, &project_id, &id)?;
    let nature = nature.trim().to_lowercase();
    task.nature = if NATURES.contains(&nature.as_str()) {
        nature
    } else {
        String::new()
    };
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

/// Retire une tâche, et ses sous-tâches avec elle.
///
/// **Supprimer plutôt qu'un état « annulée ».** Le vocabulaire d'états est
/// fermé et court exprès ; une valeur de plus allongerait toutes les listes
/// pour toujours au profit d'un cas rare. Et le fichier est dans le dépôt :
/// supprimer n'est pas détruire, `git log` l'a encore. Si c'est la *décision*
/// qui compte — « on a dit non, parce que » —, la bonne forme existe déjà :
/// clore en `terminee` avec un rendu qui l'explique.
///
/// Les sous-tâches partent avec la parente : orphelines, elles ne seraient plus
/// des cartes (le tableau ne montre que le premier rang) et deviendraient des
/// fichiers que plus rien n'affiche.
#[tauri::command]
pub fn task_delete(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<(), String> {
    let task = load(&store, &project_id, &id)?;
    // On ne retire pas un fichier sous les pieds d'un agent qui écrit dedans :
    // son `task_set_result` échouerait en silence, et le tour serait perdu.
    if task.state == TaskState::EnCours {
        return Err("a running task cannot be deleted".into());
    }

    let dir = dir(&store, &project_id)?;
    let doomed: Vec<String> = list_of(&store, &project_id)
        .into_iter()
        .filter(|t| t.parent == id)
        .map(|t| t.id)
        .chain(std::iter::once(id.clone()))
        .collect();

    for d in doomed {
        let _ = std::fs::remove_file(dir.join(format!("{d}.md")));
    }
    notify(&app);
    Ok(())
}

/// Attache le commit qui a clos la tâche. Les deux se retrouvent dans les deux
/// sens : le fichier porte le hash, le message de commit porte l'identifiant.
#[tauri::command]
pub fn task_set_commit(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    commit: String,
    stamp: String,
) -> Result<Task, String> {
    let mut task = load(&store, &project_id, &id)?;
    task.commit = commit;
    task.state = TaskState::Terminee;
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

#[tauri::command]
pub fn task_set_state(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    state: TaskState,
    stamp: String,
) -> Result<Task, String> {
    let mut task = load(&store, &project_id, &id)?;
    task.state = state;
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

// ------------------------------------------------------------- pour l'agent
//
// L'agent écrivait ces fichiers **à la main** : frontmatter reconstitué de
// mémoire, vocabulaire d'états deviné. Une machine à états que rien ne fait
// respecter dérive au premier fichier écrit, et la dérive est silencieuse —
// on ne s'en aperçoit qu'en lisant. Ces fonctions sont la seule porte.

/// Crée une tâche. Identifiant et horodatage sont **produits ici**, jamais
/// fournis : c'est ce qui garantit qu'ils sont uniformes.
pub fn create_of(
    app: &tauri::AppHandle,
    store: &SharedStore,
    project_id: &str,
    title: &str,
    request: Option<String>,
    parent: Option<String>,
    domain: Vec<String>,
    nature: Option<String>,
) -> Result<Task, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("task with no title".into());
    }

    // **On ne garde que ce qui est déclaré.** L'agent choisit dans le
    // vocabulaire du projet ; un domaine inventé serait une étiquette que
    // personne ne peut relier à quoi que ce soit, et une empreinte fausse le
    // jour où elle servira à ordonnancer. Le filtre est ici plutôt que dans
    // l'appelant : c'est la seule porte par laquelle une tâche naît.
    let declared = crate::domains::ids(store, project_id);
    let domain: Vec<String> = domain
        .into_iter()
        .map(|d| d.trim().to_string())
        .filter(|d| declared.iter().any(|k| k == d))
        .collect();

    // Même règle pour la nature, sur un vocabulaire fixé dans le code : hors
    // liste, on ne classe pas. Une valeur qu'on garderait « au cas où » finit
    // par créer une catégorie que personne n'a décidée.
    let nature = nature
        .map(|n| n.trim().to_lowercase())
        .filter(|n| NATURES.contains(&n.as_str()))
        .unwrap_or_default();
    let stamp = now_stamp();
    let task = Task {
        id: new_id(),
        title: title.lines().next().unwrap_or(title).chars().take(120).collect(),
        state: TaskState::EnAttente,
        created: stamp.clone(),
        updated: stamp,
        request: request
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| title.to_string()),
        result: String::new(),
        notes: String::new(),
        checks: Vec::new(),
        commit: String::new(),
        parent: parent.unwrap_or_default(),
        capture: String::new(),
        shot: String::new(),
        domain,
        nature,
    };
    save(store, project_id, &task)?;
    notify(app);
    Ok(task)
}

/// Change l'état d'une tâche, en refusant tout ce qui n'est pas un état connu.
pub fn set_state_of(
    app: &tauri::AppHandle,
    store: &SharedStore,
    project_id: &str,
    id: &str,
    state: &str,
) -> Result<Task, String> {
    let state = match state {
        "en_attente" => TaskState::EnAttente,
        "en_cours" => TaskState::EnCours,
        "a_valider" => TaskState::AValider,
        "terminee" => TaskState::Terminee,
        "echouee" => TaskState::Echouee,
        "bloquee" => TaskState::Bloquee,
        other => {
            return Err(format!(
                "état inconnu : « {other} ». Les seuls valides sont en_attente,                  en_cours, a_valider, terminee, echouee, bloquee."
            ))
        }
    };
    let mut task = load(store, project_id, id)?;
    task.state = state;
    task.updated = now_stamp();
    save(store, project_id, &task)?;
    notify(app);
    Ok(task)
}

/// Écrit le rendu et bascule en attente de validation. **Ce n'est pas la
/// tâche qui se déclare terminée** : elle se déclare finie de son côté, et
/// c'est l'humain qui clôt.
pub fn set_result_of(
    app: &tauri::AppHandle,
    store: &SharedStore,
    project_id: &str,
    id: &str,
    result: &str,
    notes: &str,
    checks: Vec<String>,
) -> Result<Task, String> {
    let mut task = load(store, project_id, id)?;
    task.result = result.trim().to_string();
    task.notes = notes.trim().to_string();
    task.checks = checks
        .into_iter()
        .map(|text| Check { text, done: false })
        .collect();
    task.state = TaskState::AValider;
    task.updated = now_stamp();
    save(store, project_id, &task)?;
    notify(app);
    Ok(task)
}

/// Lit une tâche entière.
pub fn get_of(store: &SharedStore, project_id: &str, id: &str) -> Result<Task, String> {
    load(store, project_id, id)
}

/// Écrit le récapitulatif de l'agent et passe la tâche en attente de
/// validation. Le rendu est **structuré** : un résumé, et une liste de
/// vérifications — jamais un pavé de prose (invariant 7).
#[tauri::command]
pub fn task_set_result(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    result: String,
    checks: Vec<String>,
    stamp: String,
    // `Option` et non `String` : l'aperçu appelle cette commande sans lui, et
    // Tauri refuserait l'appel entier pour un argument manquant. Un compte
    // rendu sans rien à signaler est le cas courant, pas une omission.
    notes: Option<String>,
) -> Result<Task, String> {
    let mut task = load(&store, &project_id, &id)?;
    task.result = result;
    task.notes = notes.unwrap_or_default().trim().to_string();
    task.checks = checks
        .into_iter()
        .filter(|c| !c.trim().is_empty())
        .map(|text| Check { text, done: false })
        .collect();
    task.state = TaskState::AValider;
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

#[tauri::command]
pub fn task_toggle_check(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    index: usize,
    done: bool,
    stamp: String,
) -> Result<Task, String> {
    let mut task = load(&store, &project_id, &id)?;
    if let Some(c) = task.checks.get_mut(index) {
        c.done = done;
    }
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}
