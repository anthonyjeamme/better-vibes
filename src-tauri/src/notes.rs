//! The project's scratch pad.
//!
//! The first piece of **work state** (charter §6): it lives in a file, **in
//! the project's repo**, not in the application's config. So git versions it,
//! it is readable and editable by hand, and any agent can read it without
//! going through our interface.
//!
//! This is the direct promotion of the scratch notes file: capturing must
//! cost nothing (invariant 4), so no form, no fields, just text you throw in.

use crate::held::held;
use std::path::{Path, PathBuf};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "notes.md";

/// Where the notes file expects to find what it points at.
///
/// Fixed, and that is the whole point: an attachment always lands in
/// `<root>/.better-vibes/attachments/`, and the notes sit in
/// `<root>/.better-vibes/`. One relative to the other is therefore always
/// `attachments/…` — nothing to compute, nothing to guess, nothing to get
/// wrong the day a project moves.
const HERE: &str = "attachments/";

fn root_of(store: &SharedStore, id: &str) -> Result<PathBuf, String> {
    held(&store)
        .get(id)
        .map(|p| p.path)
        .ok_or_else(|| format!("projet inconnu : {id}"))
}

fn notes_path(store: &SharedStore, id: &str) -> Result<PathBuf, String> {
    Ok(root_of(store, id)?.join(DIR).join(FILE))
}

/// The absolute prefix the interface works with, with its trailing separator.
pub fn absolute_dir(root: &Path) -> String {
    let mut s = root
        .join(DIR)
        .join("attachments")
        .to_string_lossy()
        .to_string();
    s.push(std::path::MAIN_SEPARATOR);
    s
}

/// Written **relative**, always.
///
/// The interface names files by their absolute path — that is what an agent
/// reads and what a thumbnail is decoded from. But this file goes into the
/// repository: cloned elsewhere, or simply moved, every absolute path in it
/// becomes a dead link, and the note that carried three screenshots carries
/// none. So the conversion happens here, at the boundary, and the two
/// directions sit side by side where they cannot drift apart.
///
/// Separators are normalised on the way out: a note written on Windows has to
/// read on a Mac, where a backslash is a character in a filename and not a
/// folder.
///
/// `here` est le chemin de ce dossier **vu depuis le fichier qu'on écrit**. Il
/// est un paramètre depuis qu'un document du dépôt passe par la même conversion :
/// les notes vivent à côté des pièces jointes, un document vit ailleurs, et
/// c'est la seule chose qui change entre les deux. Tout le reste — la raison
/// d'écrire relatif, la normalisation des séparateurs — est commun, et le
/// dupliquer aurait donné deux conversions à corriger le jour où l'une se
/// trompe.
pub fn to_disk(text: &str, root: &Path, here: &str) -> String {
    let abs = absolute_dir(root);
    let out = text.replace(&abs, here);
    if std::path::MAIN_SEPARATOR == '/' {
        return out;
    }
    out.replace(&here.replace('/', "\\"), here)
}

pub fn from_disk(text: &str, root: &Path, here: &str) -> String {
    text.replace(here, &absolute_dir(root))
}

#[tauri::command]
pub fn read_notes(store: tauri::State<'_, SharedStore>, id: String) -> Result<String, String> {
    let root = root_of(&store, &id)?;
    let path = notes_path(&store, &id)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => Ok(from_disk(&s, &root, HERE)),
        // No file yet: that isn't an error, it's an empty pad.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("lecture des notes impossible : {e}")),
    }
}

#[tauri::command]
pub fn write_notes(
    store: tauri::State<'_, SharedStore>,
    id: String,
    content: String,
) -> Result<(), String> {
    let root = root_of(&store, &id)?;
    let content = to_disk(&content, &root, HERE);
    let path = notes_path(&store, &id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    crate::fsx::write_atomic(&path, content).map_err(|e| format!("cannot write the notes: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_note_survives_being_cloned_elsewhere() {
        let root = PathBuf::from(if cfg!(windows) { r"C:\ws\proj" } else { "/ws/proj" });
        let abs = absolute_dir(&root);
        let written = format!("voir ![](
{abs}12-shot.png) et la suite");

        let on_disk = to_disk(&written, &root, HERE);
        assert!(on_disk.contains("attachments/12-shot.png"), "{on_disk}");
        assert!(!on_disk.contains("ws"), "{on_disk}");

        // And back, on another machine: the same note, pointing at the copy
        // that travelled with it.
        let elsewhere = PathBuf::from(if cfg!(windows) { r"D:\other" } else { "/other" });
        let reopened = from_disk(&on_disk, &elsewhere, HERE);
        assert!(reopened.contains(&absolute_dir(&elsewhere)), "{reopened}");
    }

    /// Le même aller-retour depuis un fichier qui n'est pas voisin des pièces
    /// jointes. C'est le cas d'un document du dépôt, et c'est la seule
    /// différence entre les deux surfaces : le préfixe remonte.
    #[test]
    fn un_document_ecrit_le_chemin_depuis_son_dossier() {
        let root = PathBuf::from(if cfg!(windows) { r"C:\ws\proj" } else { "/ws/proj" });
        let here = "../.better-vibes/attachments/";
        let written = format!("voir ![]({}12-shot.png)", absolute_dir(&root));

        let on_disk = to_disk(&written, &root, here);
        assert!(
            on_disk.contains("../.better-vibes/attachments/12-shot.png"),
            "{on_disk}"
        );
        assert_eq!(from_disk(&on_disk, &root, here), written);
    }
}
