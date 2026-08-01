//! Registre des projets.
//!
//! Attention à la distinction, elle est structurante (charte §6) :
//! l'état du *travail* (domaines, tâches, décisions) vivra dans des fichiers
//! DANS le repo de chaque projet. Ce registre-ci n'est pas ça : c'est l'état
//! propre à l'application — quels dossiers je connais, lesquels sont actifs.
//! Il a donc toute sa place dans le dossier de config de l'app.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};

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
    /// Recalculé à chaque lecture, jamais une source de vérité.
    #[serde(default)]
    pub missing: bool,
    /// Teinte stable dérivée du chemin — charte §7.
    pub accent: u8,
    /// Le groupe où l'on range ce projet. Vide = aucun.
    ///
    /// **Le groupe est le nom, il n'y a pas de registre.** Un groupe existe
    /// parce qu'un projet s'en réclame, et disparaît quand le dernier le
    /// quitte. Une liste de groupes tenue à part serait une seconde vérité à
    /// synchroniser, avec ses entrées vides et ses orphelins.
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
                // On ne perd jamais le fichier de l'utilisateur en silence.
                log::error!("registre illisible ({e}), on repart d'une liste vide");
                Registry::default()
            }),
            Err(_) => Registry::default(),
        };

        Ok(Self { file, registry })
    }

    fn save(&self) {
        match serde_json::to_string_pretty(&self.registry) {
            Ok(raw) => {
                if let Err(e) = fs::write(&self.file, raw) {
                    log::error!("cannot write the registry: {e}");
                }
            }
            Err(e) => log::error!("cannot serialise the registry: {e}"),
        }
    }

    fn sorted(&self) -> Vec<Project> {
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

        // Le plus récemment ouvert d'abord : c'est le meilleur indice de ce
        // qu'on cherche. Les groupes font le rangement volontaire, l'épingle
        // n'avait plus rien à trancher.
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

    /// Ajoute un dossier. Si on le connaît déjà, on le réactive plutôt que de
    /// créer un doublon — réduire la friction, pas la déplacer.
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

/// Identité stable d'un projet = son chemin normalisé.
/// Sur Windows la casse n'est pas signifiante, on la neutralise.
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

// ------------------------------------------------------------------ commandes

#[tauri::command]
pub fn list_projects(store: State<'_, SharedStore>) -> Vec<Project> {
    store.lock().unwrap().sorted()
}

#[tauri::command]
pub fn get_project(store: State<'_, SharedStore>, id: String) -> Option<Project> {
    let mut p = store.lock().unwrap().get(&id)?;
    p.missing = !p.path.is_dir();
    Some(p)
}

/// Ouvre le sélecteur natif. `None` si l'utilisateur annule.
///
/// **`async` obligatoire.** La boîte native bloque jusqu'au choix : sur le fil
/// principal, l'application entière est figée pendant ce temps.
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

    let mut store = store.lock().unwrap();
    let project = store.upsert(path);
    store.save();
    Ok(Some(project))
}

#[tauri::command]
pub fn set_project_status(
    store: State<'_, SharedStore>,
    id: String,
    status: ProjectStatus,
) -> Vec<Project> {
    let mut store = store.lock().unwrap();
    if let Some(p) = store.find_mut(&id) {
        p.status = status;
    }
    store.save();
    store.sorted()
}

/// Range un projet dans un groupe. Un nom vide l'en sort.
#[tauri::command]
pub fn set_project_group(store: State<'_, SharedStore>, id: String, group: String) -> Vec<Project> {
    let mut store = store.lock().unwrap();
    if let Some(p) = store.find_mut(&id) {
        p.group = group.trim().chars().take(40).collect();
    }
    store.save();
    store.sorted()
}

/// Renomme un groupe, donc **tous les projets qui s'en réclament**.
///
/// C'est la seule façon de renommer quelque chose qui n'existe pas en tant que
/// tel : le groupe est le nom, il n'a pas d'identité ailleurs. Renommer, c'est
/// donc réécrire l'étiquette partout où elle est portée.
#[tauri::command]
pub fn rename_project_group(store: State<'_, SharedStore>, from: String, to: String) -> Vec<Project> {
    let to: String = to.trim().chars().take(40).collect();
    let mut store = store.lock().unwrap();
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
    let mut store = store.lock().unwrap();
    if let Some(p) = store.find_mut(&id) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            p.name = trimmed.to_string();
        }
    }
    store.save();
    store.sorted()
}

/// Retire de la liste. Ne touche jamais au disque.
#[tauri::command]
pub fn forget_project(store: State<'_, SharedStore>, id: String) -> Vec<Project> {
    let mut store = store.lock().unwrap();
    store.registry.projects.retain(|p| p.id != id);
    store.save();
    store.sorted()
}

#[tauri::command]
pub fn reveal_in_explorer(app: AppHandle, store: State<'_, SharedStore>, id: String) {
    use tauri_plugin_opener::OpenerExt;

    let Some(project) = store.lock().unwrap().get(&id) else {
        return;
    };
    if let Err(e) = app.opener().reveal_item_in_dir(&project.path) {
        log::error!("reveal impossible : {e}");
    }
}

/// Ouvre une URL dans le navigateur du système.
/// Indispensable dès qu'on affiche du markdown : sans ça, cliquer un lien fait
/// naviguer la webview et l'application disparaît sous la page web.
#[tauri::command]
pub fn open_external(app: AppHandle, url: String) {
    use tauri_plugin_opener::OpenerExt;

    if !(url.starts_with("https://") || url.starts_with("http://")) {
        log::warn!("link refused (scheme not allowed): {url}");
        return;
    }
    if let Err(e) = app.opener().open_url(url, None::<&str>) {
        log::error!("ouverture du lien impossible : {e}");
    }
}

/// Ce que `.better-vibes/` ne doit **pas** emporter dans le dépôt.
///
/// Le reste du dossier est du travail et part avec le projet : les notes, les
/// tâches, les remarques et leurs photos, la façon de lancer le projet, ses
/// adresses. C'est tout l'intérêt du §6 — celui qui clone trouve l'état, et
/// l'agent lit exactement ce que l'humain lit.
///
/// Ces trois-là n'en sont pas, chacun pour une raison différente, et la raison
/// est écrite dans le fichier : elle sert à trancher les cas suivants sans
/// rejouer le débat.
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
];

/// Complète `.better-vibes/.gitignore` — sans jamais écraser ce qui s'y trouve.
///
/// **Compléter et non réécrire**, parce que le fichier existe déjà dans les
/// projets ouverts avant que cette liste ne s'allonge : le tester puis ne rien
/// faire, comme on le faisait, les condamnait à la version d'origine. Et parce
/// qu'on ne s'autorise pas à jeter une ligne qu'un humain aurait ajoutée.
pub fn ensure_ignore(root: &Path) {
    let dir = root.join(".better-vibes");
    // Le dossier est créé ici plutôt qu'attendu : **la règle doit précéder le
    // fichier qu'elle ignore.** Écrite après, elle arrive trop tard pour
    // quelqu'un qui commite dans la foulée de sa première conversation.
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
        out.push_str("# Écrit par better-vibes.\n");
    } else if !out.ends_with('\n') {
        out.push('\n');
    }
    for (rule, why) in missing {
        out.push_str(&format!("\n# {why}\n{rule}\n"));
    }
    let _ = std::fs::write(&path, out);
}

/// Horodate l'ouverture. Appelé par la couche fenêtres.
pub fn touch_opened(store: &SharedStore, id: &str) {
    let mut store = store.lock().unwrap();
    let mut root = None;
    if let Some(p) = store.find_mut(id) {
        p.last_opened_at = Some(now_ms());
        p.status = ProjectStatus::Active;
        root = Some(p.path.clone());
    }
    store.save();
    drop(store);

    // Ouvrir un projet, c'est le seul moment où l'on est sûr de passer avant
    // tout ce que l'application y écrira ensuite.
    if let Some(root) = root {
        ensure_ignore(&root);
    }
}
