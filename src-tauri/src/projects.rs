//! The project registry.
//!
//! Mind the distinction, it's structural (charter §6): the state of the *work*
//! (domains, tasks, decisions) will live in files INSIDE each project's repo.
//! This registry is not that: it's the application's own state — which folders
//! I know about, which are active. So it belongs in the app's config folder.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use crate::held::held;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectStatus {
    Active,
    Archived,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub path: PathBuf,
    pub name: String,
    pub status: ProjectStatus,
    pub created_at: i64,
    pub last_opened_at: Option<i64>,
    /// Recomputed on every read, never a source of truth.
    #[serde(default)]
    pub missing: bool,
    /// Stable hue derived from the path — charter §7.
    pub accent: u8,
    /// The group this project is filed under. Empty = none.
    ///
    /// **The group is the name, there is no registry.** A group exists because a
    /// project claims it, and disappears when the last one leaves. A separate
    /// list of groups would be a second truth to keep in sync, with its empty
    /// entries and its orphans.
    #[serde(default)]
    pub group: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Registry {
    #[serde(default)]
    pub projects: Vec<Project>,
}

pub struct Store {
    file: PathBuf,
    registry: Registry,
}

impl Store {
    pub fn load(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let dir = app.path().app_config_dir()?;
        fs::create_dir_all(&dir)?;
        let file = dir.join("projects.json");

        let registry = match fs::read_to_string(&file) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|e| {
                // We never lose the user's file silently — and "silently" was
                // exactly what happened next: the first `save()` overwrote the
                // unreadable original, and the whole list was gone for good.
                // The copy keeps the evidence until someone can look at it.
                let bak = file.with_extension("json.bak");
                match fs::copy(&file, &bak) {
                    Ok(_) => log::error!(
                        "registre illisible ({e}) : copie gardée dans {}, on repart d'une liste vide",
                        bak.display()
                    ),
                    Err(c) => log::error!(
                        "registre illisible ({e}), et la copie de sauvegarde a échoué ({c})"
                    ),
                }
                Registry::default()
            }),
            Err(_) => Registry::default(),
        };

        Ok(Self { file, registry })
    }

    fn save(&self) {
        match serde_json::to_string_pretty(&self.registry) {
            Ok(raw) => {
                if let Err(e) = crate::fsx::write_atomic(&self.file, raw) {
                    log::error!("cannot write the registry: {e}");
                }
            }
            Err(e) => log::error!("cannot serialise the registry: {e}"),
        }
    }

    pub(crate) fn sorted(&self) -> Vec<Project> {
        let mut out: Vec<Project> = self
            .registry
            .projects
            .iter()
            .cloned()
            .map(|mut p| {
                p.missing = !p.path.is_dir();
                p
            })
            .collect();

        // Most recently opened first: it's the best clue to what you're looking
        // for. Groups do the deliberate filing, so the pin had nothing left to
        // settle.
        out.sort_by(|a, b| {
            b.last_opened_at
                .cmp(&a.last_opened_at)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        out
    }

    fn find_mut(&mut self, id: &str) -> Option<&mut Project> {
        self.registry.projects.iter_mut().find(|p| p.id == id)
    }

    fn all_mut(&mut self) -> impl Iterator<Item = &mut Project> {
        self.registry.projects.iter_mut()
    }

    pub fn get(&self, id: &str) -> Option<Project> {
        self.registry.projects.iter().find(|p| p.id == id).cloned()
    }

    /// Adds a folder. If we already know it, we reactivate it rather than
    /// create a duplicate — reduce friction, don't move it.
    fn upsert(&mut self, path: PathBuf) -> Project {
        let id = id_for(&path);

        if let Some(existing) = self.find_mut(&id) {
            existing.status = ProjectStatus::Active;
            return existing.clone();
        }

        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.to_string_lossy().to_string());

        let project = Project {
            accent: (fnv1a(&id) % 12) as u8,
            id,
            path,
            name,
            status: ProjectStatus::Active,
            created_at: now_ms(),
            last_opened_at: None,
            missing: false,
            group: String::new(),
        };

        self.registry.projects.push(project.clone());
        project
    }
}

pub type SharedStore = Mutex<Store>;

/// La racine d'un projet, par son identifiant.
///
/// Sept modules avaient chacun leur copie de ces quatre lignes, avec le même
/// message d'erreur dans deux langues. C'est **le** point de passage : tout ce
/// qui touche un fichier du dépôt commence ici.
pub fn root_of(store: &SharedStore, id: &str) -> Result<PathBuf, String> {
    held(store)
        .get(id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {id}"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// A project's stable identity = its normalised path.
/// On Windows case isn't meaningful, so we neutralise it.
fn id_for(path: &Path) -> String {
    let mut s = path.to_string_lossy().replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    if cfg!(windows) {
        s = s.to_lowercase();
    }
    format!("{:016x}", fnv1a(&s))
}

// ------------------------------------------------------------------- commands

#[tauri::command]
pub fn list_projects(store: State<'_, SharedStore>) -> Vec<Project> {
    held(&store).sorted()
}

#[tauri::command]
pub fn get_project(store: State<'_, SharedStore>, id: String) -> Option<Project> {
    let mut p = held(&store).get(&id)?;
    p.missing = !p.path.is_dir();
    Some(p)
}

/// Opens the native picker. `None` if the user cancels.
///
/// **`async` is mandatory.** The native dialog blocks until they choose: on the
/// main thread, the whole application is frozen for that long.
#[tauri::command]
pub async fn pick_project(app: AppHandle, store: State<'_, SharedStore>) -> Result<Option<Project>, String> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog
            .dialog()
            .file()
            .set_title("Choisir le dossier du projet")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("file picker interrupted: {e}"))?;

    let Some(picked) = picked else {
        return Ok(None);
    };
    let Ok(path) = picked.into_path() else {
        return Ok(None);
    };

    // Le registre appartient au moteur : en deux processus, c'est le service
    // qui l'écrit, et cette fenêtre n'a fait que montrer le dialogue.
    if crate::link::role() == crate::link::Role::Client {
        let added = crate::link::call(
            "add_project",
            serde_json::json!({ "path": path.to_string_lossy() }),
        )?;
        return serde_json::from_value(added).map(Some).map_err(|e| e.to_string());
    }

    let mut store = held(&store);
    let project = store.upsert(path);
    store.save();
    Ok(Some(project))
}

/// Ajoute un dossier au registre — la moitié « moteur » de `pick_project`,
/// quand le dialogue s'est ouvert dans un autre processus.
#[tauri::command]
pub fn add_project(store: State<'_, SharedStore>, path: String) -> Project {
    let mut store = held(&store);
    let project = store.upsert(PathBuf::from(path));
    store.save();
    project
}

/// Un projet vient d'être ouvert dans une fenêtre d'un client.
#[tauri::command]
pub fn touch_project(store: State<'_, SharedStore>, id: String) {
    touch_opened(&store, &id);
}

/// Relit le registre sur le disque. Pour le client, qui ne l'écrit jamais :
/// sa copie n'est qu'un reflet de celle du service, et un reflet se rafraîchit
/// avant d'être lu.
pub fn refresh(app: &AppHandle) {
    let Some(store) = app.try_state::<SharedStore>() else { return };
    if let Ok(fresh) = Store::load(app) {
        *held(&store) = fresh;
    }
}

#[tauri::command]
pub fn set_project_status(
    store: State<'_, SharedStore>,
    id: String,
    status: ProjectStatus,
) -> Vec<Project> {
    let mut store = held(&store);
    if let Some(p) = store.find_mut(&id) {
        p.status = status;
    }
    store.save();
    store.sorted()
}

/// Files a project under a group. An empty name takes it out.
#[tauri::command]
pub fn set_project_group(store: State<'_, SharedStore>, id: String, group: String) -> Vec<Project> {
    let mut store = held(&store);
    if let Some(p) = store.find_mut(&id) {
        p.group = group.trim().chars().take(40).collect();
    }
    store.save();
    store.sorted()
}

/// Renames a group, and therefore **every project claiming it**.
///
/// It's the only way to rename something that doesn't exist as such: the group
/// is the name, it has no identity anywhere else. Renaming therefore means
/// rewriting the label everywhere it is carried.
#[tauri::command]
pub fn rename_project_group(store: State<'_, SharedStore>, from: String, to: String) -> Vec<Project> {
    let to: String = to.trim().chars().take(40).collect();
    let mut store = held(&store);
    for p in store.all_mut() {
        if p.group == from {
            p.group = to.clone();
        }
    }
    store.save();
    store.sorted()
}

#[tauri::command]
pub fn rename_project(store: State<'_, SharedStore>, id: String, name: String) -> Vec<Project> {
    let mut store = held(&store);
    if let Some(p) = store.find_mut(&id) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            p.name = trimmed.to_string();
        }
    }
    store.save();
    store.sorted()
}

/// Removes it from the list. Never touches the disk.
#[tauri::command]
pub fn forget_project(store: State<'_, SharedStore>, id: String) -> Vec<Project> {
    let mut store = held(&store);
    store.registry.projects.retain(|p| p.id != id);
    store.save();
    store.sorted()
}

/// **`async`, parce qu'on sort du processus.** Ouvrir l'Explorateur sur un
/// dossier passe par le shell de Windows, qui peut mettre plusieurs secondes à
/// répondre s'il est occupé — et sur le fil de l'interface, ces secondes-là sont
/// une fenêtre gelée. Le `Result` n'est pas un caprice : Tauri l'exige d'une
/// commande `async` qui emprunte un `State`.
#[tauri::command]
pub async fn reveal_in_explorer(
    app: AppHandle,
    store: State<'_, SharedStore>,
    id: String,
) -> Result<(), String> {
    let Some(project) = held(&store).get(&id) else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        if let Err(e) = app.opener().reveal_item_in_dir(&project.path) {
            log::error!("reveal impossible : {e}");
        }
    })
    .await
    .map_err(|e| format!("ouverture de l'Explorateur interrompue : {e}"))
}

/// Le fichier lui-même, montré dans l'Explorateur, sélectionné.
///
/// Le chemin arrive d'un diff du fil, donc **d'un agent** : il passe par la
/// même frontière que les documents (`documents::inside`), racine du projet
/// vérifiée après résolution des liens. Sans elle, un `path` inventé dans un
/// `tool_call` ouvrait n'importe quel dossier de la machine sur un clic droit.
///
/// `async` et `spawn_blocking` pour la raison d'au-dessus : c'est le shell de
/// Windows, et il prend son temps.
#[tauri::command]
pub async fn reveal_file(
    app: AppHandle,
    store: State<'_, SharedStore>,
    project: String,
    path: String,
) -> Result<(), String> {
    let root = root_of(&store, &project)?;
    let real = crate::documents::inside(&root, &path)?;
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        if let Err(e) = app.opener().reveal_item_in_dir(&real) {
            log::error!("reveal impossible : {e}");
        }
    })
    .await
    .map_err(|e| format!("ouverture de l'Explorateur interrompue : {e}"))
}

/// Le fichier, ouvert par **l'application que le système a choisie**.
///
/// On ne décide pas avec quoi : un `.rs` va à l'éditeur qui l'a réclamé, un
/// `.png` à la visionneuse. C'est le seul geste que l'atelier ne sait pas faire
/// lui-même et qu'on allait chercher dehors.
///
/// Même frontière que `reveal_file`, et pour la même raison — celle-ci est la
/// plus sensible des deux : ouvrir, c'est exécuter le programme associé.
#[tauri::command]
pub async fn open_file(
    app: AppHandle,
    store: State<'_, SharedStore>,
    project: String,
    path: String,
) -> Result<(), String> {
    let root = root_of(&store, &project)?;
    let real = crate::documents::inside(&root, &path)?;
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        if let Err(e) = app
            .opener()
            .open_path(real.to_string_lossy().to_string(), None::<&str>)
        {
            log::error!("ouverture du fichier impossible : {e}");
        }
    })
    .await
    .map_err(|e| format!("ouverture du fichier interrompue : {e}"))
}

/// Opens a URL in the system browser.
/// Essential as soon as we render markdown: without it, clicking a link makes
/// the webview navigate and the application disappears under the web page.
///
/// **`async` pour la même raison que ci-dessus** : lancer le navigateur est un
/// appel au shell, et un navigateur qui démarre à froid prend son temps.
#[tauri::command]
pub async fn open_external(app: AppHandle, url: String) {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        log::warn!("link refused (scheme not allowed): {url}");
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        if let Err(e) = app.opener().open_url(url, None::<&str>) {
            log::error!("ouverture du lien impossible : {e}");
        }
    })
    .await;
}

/// What `.better-vibes/` must **not** carry into the repository.
///
/// The rest of the folder is work and goes with the project: the notes, the
/// tasks, the remarks and their shots, how to run the project, its addresses.
/// That's the whole point of §6 — whoever clones finds the state, and the
/// agent reads exactly what the human reads.
///
/// These four aren't, each for a different reason, and the reason is written
/// in the file: it's there to settle the next cases without replaying the
/// debate.
const IGNORE: &[(&str, &str)] = &[
    (
        "logs/",
        "Sortie d'exécution, et les transcriptions de conversation avec elle.\n\
         Ça se régénère et ça ne se relit pas.",
    ),
    (
        "conversations.json",
        "L'état de mon poste : quels fils sont ouverts, dans quel cadre, de\n\
         # quelle couleur. Personne d'autre n'en veut, et les identifiants de\n\
         # session qu'il désigne vivent hors du dépôt — cloné, il ne rouvrirait\n\
         # rien. Il change aussi à chaque onglet ouvert ou fermé : versionné, il\n\
         # salit `git status` toute la journée.",
    ),
    (
        "attachments/",
        "Les images collées dans une conversation. Une conversation est\n\
         # éphémère ; une tâche ne l'est pas, et ses photos à elle sont dans\n\
         # captures/.",
    ),
    (
        "usage.jsonl",
        "Ce que ce poste a dépensé en agents jetables. Les trois autres\n\
         # origines — terminal, conversation, exécution — se lisent dans le\n\
         # stockage de Claude Code, qui ne part pas avec le dépôt. Versionné,\n\
         # ce registre serait le seul à voyager : après un clone, la note de\n\
         # consommation afficherait les agents jetables de tout le monde et\n\
         # rien d'autre — un total partiel qui se lit comme un total. Il\n\
         # s'allonge en plus à chaque titre calculé, et deux branches qui\n\
         # travaillent se heurtent sur sa dernière ligne.",
    ),
];

/// Completes `.better-vibes/.gitignore` — without ever overwriting what's
/// there.
///
/// **Complete, don't rewrite**, because the file already exists in projects
/// opened before this list grew: testing for it and then doing nothing, as we
/// did, condemned them to the original version. And because we don't allow
/// ourselves to drop a line a human may have added.
pub fn ensure_ignore(root: &Path) {
    let dir = root.join(".better-vibes");
    // The folder is created here rather than assumed: **the rule must come
    // before the file it ignores.** Written afterwards, it arrives too late for
    // someone who commits right after their first conversation.
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join(".gitignore");
    let current = std::fs::read_to_string(&path).unwrap_or_default();

    let missing: Vec<&(&str, &str)> = IGNORE
        .iter()
        .filter(|(rule, _)| !current.lines().any(|l| l.trim() == *rule))
        .collect();
    if missing.is_empty() {
        return;
    }

    let mut out = current;
    if out.is_empty() {
        out.push_str("# Written by better-vibes.\n");
    } else if !out.ends_with('\n') {
        out.push('\n');
    }
    for (rule, why) in missing {
        out.push_str(&format!("\n# {why}\n{rule}\n"));
    }
    let _ = crate::fsx::write_atomic(&path, out);
}

/// Stamps the opening. Called by the windows layer.
pub fn touch_opened(store: &SharedStore, id: &str) {
    if crate::link::role() == crate::link::Role::Client {
        let _ = crate::link::call("touch_project", serde_json::json!({ "id": id }));
        return;
    }
    let mut store = held(&store);
    let mut root = None;
    if let Some(p) = store.find_mut(id) {
        p.last_opened_at = Some(now_ms());
        p.status = ProjectStatus::Active;
        root = Some(p.path.clone());
    }
    store.save();
    drop(store);

    // Opening a project is the only moment we're sure to run before everything
    // the application will write there afterwards.
    if let Some(root) = root {
        ensure_ignore(&root);
    }
}
