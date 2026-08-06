//! Ce dont un fil parle, et ce qu'il refuse de perdre de vue.
//!
//! `.better-vibes/subjects.json`, dans le dépôt (§6). Un sujet est une échelle
//! qui manquait : le domaine dure autant que le projet, la tâche se termine en
//! quelques heures, et entre les deux vivent les choses qu'on construit pendant
//! des semaines — « l'éditeur de HUD » n'est ni l'un ni l'autre.
//!
//! **Un sujet ne possède rien** (§2). Ce sont les autres objets qui le
//! désignent : une conversation porte son identifiant, et plus tard peut-être
//! des tâches et des captures. L'inverse — un sujet qui contiendrait ses
//! tâches — casserait le jour où une tâche relève de deux sujets, et ce jour
//! arrive toujours.
//!
//! Le mot compte : le nom **est** l'instruction. « Reste sur le sujet », « ça,
//! c'est un autre sujet » — il n'y a rien à traduire entre ce qui est à l'écran
//! et ce que l'agent doit tenir.

use serde::{Deserialize, Serialize};

use crate::held::held;
use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "subjects.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subject {
    pub id: String,
    pub name: String,
    /// Ce que ce sujet couvre, écrit à la main, en quelques lignes au plus.
    ///
    /// C'est ce texte qui part dans la situation du fil rattaché : il n'a donc
    /// pas à être joli, il a à être **utilisable comme cap**. Vide, le nom seul
    /// fait office de cadrage — moins précis, mais ce n'est pas rien.
    #[serde(default)]
    pub scope: String,
}

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    let root = held(&store)
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    Ok(root.join(DIR).join(FILE))
}

fn load(store: &SharedStore, project_id: &str) -> Vec<Subject> {
    path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Vec<Subject>>(&raw).ok())
        .unwrap_or_default()
}

fn save(store: &SharedStore, project_id: &str, list: &[Subject]) -> Result<(), String> {
    let p = path(store, project_id)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))
}

/// Un sujet par son identifiant, pour qui ne veut pas la liste.
///
/// Sert à la situation, qui n'a qu'un identifiant en main et se moque des
/// autres. `None` quand il a été supprimé : un fil qui pointe vers un sujet
/// mort perd son cap sans que rien ne casse, ce qui est exactement ce qu'on a
/// décidé — supprimer un sujet ne touche pas aux fils.
pub fn find(store: &SharedStore, project_id: &str, id: &str) -> Option<Subject> {
    if id.is_empty() {
        return None;
    }
    load(store, project_id).into_iter().find(|s| s.id == id)
}

#[tauri::command]
pub fn subjects_list(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Subject> {
    load(&store, &project_id)
}

#[tauri::command]
pub fn subject_create(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    name: String,
) -> Result<Vec<Subject>, String> {
    let mut list = load(&store, &project_id);
    if list.iter().any(|s| s.id == id) {
        return Ok(list);
    }
    list.push(Subject {
        id,
        name: name.trim().to_string(),
        scope: String::new(),
    });
    save(&store, &project_id, &list)?;
    Ok(list)
}

/// Le nom et le cadrage se posent ensemble : on renomme rarement sans préciser.
#[tauri::command]
pub fn subject_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    name: String,
    scope: String,
) -> Result<Vec<Subject>, String> {
    let mut list = load(&store, &project_id);
    if let Some(s) = list.iter_mut().find(|s| s.id == id) {
        s.name = name.trim().to_string();
        s.scope = scope.trim().to_string();
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

/// **Les fils rattachés ne sont pas touchés.** Ils perdent leur cap, c'est
/// tout : `find` ne trouvera plus rien et la situation repartira sans bloc de
/// cadrage. Nettoyer les conversations d'ici ferait du sujet un propriétaire,
/// et aucun objet ne l'est.
#[tauri::command]
pub fn subject_remove(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<Vec<Subject>, String> {
    let mut list = load(&store, &project_id);
    list.retain(|s| s.id != id);
    save(&store, &project_id, &list)?;
    Ok(list)
}
