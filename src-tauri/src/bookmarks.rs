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

use crate::jsonfile;
use crate::projects::SharedStore;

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
    jsonfile::path_in(store, project_id, FILE)
}

fn load(store: &SharedStore, project_id: &str) -> Vec<Bookmark> {
    path(store, project_id)
        .map(|p| jsonfile::read(&p))
        .unwrap_or_default()
}

/// Lire, modifier, réécrire — sous le verrou du fichier. Voir `jsonfile`.
fn update(
    store: &SharedStore,
    project_id: &str,
    f: impl FnOnce(&mut Vec<Bookmark>) -> bool,
) -> Result<Vec<Bookmark>, String> {
    jsonfile::update(&path(store, project_id)?, f)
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

#[tauri::command(async)]
pub fn bookmarks_list(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Bookmark> {
    load(&store, &project_id)
}

/// Sets a page aside. Called again on a page we already know, it only refreshes
/// its title — the page may have changed it since.
#[tauri::command(async)]
pub fn bookmark_add(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    url: String,
    title: String,
) -> Result<Vec<Bookmark>, String> {
    update(&store, &project_id, |list| {
        match list.iter_mut().find(|b| same(&b.url, &url)) {
            Some(b) => {
                if !title.trim().is_empty() {
                    b.title = title.trim().to_string();
                }
            }
            // Last in, first shown: we've just set it aside, that's the one
            // we're about to reach for again.
            None => list.insert(
                0,
                Bookmark {
                    url: url.trim().to_string(),
                    title: title.trim().to_string(),
                },
            ),
        }
        true
    })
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
#[tauri::command(async)]
pub fn bookmark_rename(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    url: String,
    title: String,
) -> Result<Vec<Bookmark>, String> {
    let title = title.trim().to_string();
    update(&store, &project_id, |list| {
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
        true
    })
}

#[tauri::command(async)]
pub fn bookmark_remove(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    url: String,
) -> Result<Vec<Bookmark>, String> {
    update(&store, &project_id, |list| {
        let before = list.len();
        list.retain(|b| !same(&b.url, &url));
        list.len() != before
    })
}
