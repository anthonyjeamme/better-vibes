//! Bloc-notes du projet.
//!
//! Premier morceau d'**état de travail** (charte §6) : il vit dans un fichier,
//! **dans le repo du projet**, pas dans la config de l'application. Il est donc
//! versionné par git, lisible et éditable à la main, et n'importe quel agent
//! peut le lire sans passer par notre interface.
//!
//! C'est la promotion directe du fichier de notes en vrac : la capture ne doit
//! rien coûter (invariant 4), donc pas de formulaire, pas de champs, juste du
//! texte qu'on jette.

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
        // Pas encore de fichier : ce n'est pas une erreur, c'est un bloc vide.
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
    std::fs::write(&path, content).map_err(|e| format!("cannot write the notes: {e}"))
}
