//! Les favoris d'un projet.
//!
//! `.better-vibes/bookmarks.json`, dans le repo (§6) — donc partagés avec qui
//! ouvre le projet, et non rangés dans un profil de navigateur sur une seule
//! machine. C'est tout l'écart entre « mes marque-pages » et **les adresses de
//! ce projet** : le staging, l'admin, la page de connexion de test. Celui qui
//! arrive n'a pas à les demander.
//!
//! Le format est volontairement plat et sans identifiant : l'adresse **est**
//! l'identité. On ne peut donc pas mettre deux fois la même page, ce qui est
//! exactement ce qu'on veut d'un favori.

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "bookmarks.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub url: String,
    /// Le titre de la page au moment où on l'a mise de côté. Vide si elle ne
    /// l'avait pas encore dit — l'affichage retombe alors sur l'adresse.
    #[serde(default)]
    pub title: String,
}

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    let root = store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    Ok(root.join(DIR).join(FILE))
}

fn load(store: &SharedStore, project_id: &str) -> Vec<Bookmark> {
    path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Vec<Bookmark>>(&raw).ok())
        .unwrap_or_default()
}

fn save(store: &SharedStore, project_id: &str, list: &[Bookmark]) -> Result<(), String> {
    let p = path(store, project_id)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&p, body).map_err(|e| format!("cannot write: {e}"))
}

/// Deux adresses désignent le même favori si tout compte sauf l'ancre.
///
/// L'ancre est une position dans une page, pas une page : `#tarifs` et
/// `#contact` ne méritent pas deux favoris. Le reste — chemin, requête — fait
/// partie de l'adresse et distingue.
fn same(a: &str, b: &str) -> bool {
    let cut = |s: &str| s.split('#').next().unwrap_or(s).trim_end_matches('/').to_string();
    cut(a) == cut(b)
}

#[tauri::command]
pub fn bookmarks_list(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Bookmark> {
    load(&store, &project_id)
}

/// Met une page de côté. Rappelée sur une page déjà connue, elle ne fait que
/// rafraîchir son titre — la page a pu en changer depuis.
#[tauri::command]
pub fn bookmark_add(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    url: String,
    title: String,
) -> Result<Vec<Bookmark>, String> {
    let mut list = load(&store, &project_id);
    match list.iter_mut().find(|b| same(&b.url, &url)) {
        Some(b) => {
            if !title.trim().is_empty() {
                b.title = title.trim().to_string();
            }
        }
        // Le dernier arrivé en tête : on vient de le mettre de côté, c'est de
        // celui-là qu'on va se resservir.
        None => list.insert(
            0,
            Bookmark {
                url: url.trim().to_string(),
                title: title.trim().to_string(),
            },
        ),
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

/// Donne son nom à une page — et la met de côté par la même occasion.
///
/// Nommer et mettre en favori sont **le même geste**, et c'est délibéré. Un nom
/// qu'on perdrait en fermant l'onglet aurait été écrit pour rien ; et la seule
/// chose à laquelle un nom peut appartenir durablement, dans ce projet, c'est
/// l'adresse. Renommer crée donc le favori s'il n'existait pas.
///
/// Un nom vide n'efface pas le favori : il rend la page à son propre titre.
/// Retirer et renommer sont deux gestes distincts, et les confondre ferait
/// disparaître un favori sur une frappe malheureuse.
#[tauri::command]
pub fn bookmark_rename(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    url: String,
    title: String,
) -> Result<Vec<Bookmark>, String> {
    let mut list = load(&store, &project_id);
    let title = title.trim().to_string();
    match list.iter_mut().find(|b| same(&b.url, &url)) {
        Some(b) => b.title = title,
        None => list.insert(
            0,
            Bookmark {
                url: url.trim().to_string(),
                title,
            },
        ),
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

#[tauri::command]
pub fn bookmark_remove(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    url: String,
) -> Result<Vec<Bookmark>, String> {
    let mut list = load(&store, &project_id);
    list.retain(|b| !same(&b.url, &url));
    save(&store, &project_id, &list)?;
    Ok(list)
}
