//! The project's scratch pad.
//!
//! The first piece of **work state** (charter §6): it lives in a file, **in
//! the project's repo**, not in the application's config. So git versions it,
//! it is readable and editable by hand, and any agent can read it without
//! going through our interface.
//!
//! This is the direct promotion of the scratch notes file: capturing must
//! cost nothing (invariant 4), so no form, no fields, just text you throw in.

use std::path::PathBuf;

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "notes.md";

fn notes_path(store: &SharedStore, id: &str) -> Result<PathBuf, String> {
    let project = store
        .lock()
        .unwrap()
        .get(id)
        .ok_or_else(|| format!("projet inconnu : {id}"))?;
    Ok(project.path.join(DIR).join(FILE))
}

#[tauri::command]
pub fn read_notes(store: tauri::State<'_, SharedStore>, id: String) -> Result<String, String> {
    let path = notes_path(&store, &id)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => Ok(s),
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
    let path = notes_path(&store, &id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    crate::fsx::write_atomic(&path, content).map_err(|e| format!("cannot write the notes: {e}"))
}
