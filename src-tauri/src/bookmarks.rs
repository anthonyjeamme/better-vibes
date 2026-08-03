//! A project's bookmarks.
//!
//! `.better-vibes/bookmarks.json`, in the repo (§6) — so shared with whoever
//! opens the project, rather than filed in a browser profile on a single
//! machine. That's the whole gap between “my bookmarks” and **this project's
//! addresses**: staging, the admin, the test login page. Whoever arrives
//! doesn't have to ask for them.
//!
//! The format is deliberately flat and identifier-free: the address **is** the
//! identity. So you can't add the same page twice, which is exactly what you
//! want from a bookmark.

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "bookmarks.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub url: String,
    /// The page's title when it was set aside. Empty if it hadn't said one yet —
    /// the display then falls back to the address.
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
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))
}

/// Two addresses point at the same bookmark if everything but the anchor
/// matches.
///
/// An anchor is a position in a page, not a page: `#pricing` and `#contact`
/// don't deserve two bookmarks. The rest — path, query — is part of the
/// address and distinguishes.
fn same(a: &str, b: &str) -> bool {
    let cut = |s: &str| s.split('#').next().unwrap_or(s).trim_end_matches('/').to_string();
    cut(a) == cut(b)
}

#[tauri::command]
pub fn bookmarks_list(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Bookmark> {
    load(&store, &project_id)
}

/// Sets a page aside. Called again on a page we already know, it only refreshes
/// its title — the page may have changed it since.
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
        // Last in, first shown: we've just set it aside, that's the one we're
        // about to reach for again.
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

/// Gives a page its name — and sets it aside at the same time.
///
/// Naming and bookmarking are **the same gesture**, deliberately. A name lost
/// when the tab closes would have been written for nothing; and the only thing
/// a name can durably belong to, in this project, is the address. So renaming
/// creates the bookmark if it didn't exist.
///
/// An empty name doesn't erase the bookmark: it gives the page back its own
/// title. Removing and renaming are two distinct gestures, and confusing them
/// would make a bookmark vanish on one unlucky keystroke.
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
