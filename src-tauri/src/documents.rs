//! Un fichier du dépôt, ouvert en lecture.
//!
//! **Le manque qu'il comble.** Un agent écrit « la spec est dans
//! `docs/profils-visiteurs.md` », et ce chemin n'est qu'un mot. Le fichier a été
//! écrit sous nos yeux, ses diffs défilent dans le fil, et il n'existe aucune
//! façon de le *lire*. On sortait de l'outil pour ouvrir ce que l'outil venait
//! de produire.
//!
//! **Pas de registre, et c'est la décision qui compte.** Déclarer quelque part
//! la liste des documents du projet serait un second exemplaire de ce que git
//! tient déjà, et il se désynchroniserait au premier fichier ajouté sans être
//! déclaré. Le dépôt *est* le catalogue. Il n'y a donc rien à formaliser :
//! seulement une lecture, confinée.
//!
//! **Confinée**, parce que le chemin vient d'un agent. C'est du texte produit
//! par un modèle : `../../.ssh/id_rsa` est un chemin parfaitement valide, et
//! rien dans le fil ne dirait qu'il a été suivi. La racine du projet est donc
//! une frontière vérifiée après résolution des liens, pas avant.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::held::held;
use crate::projects::SharedStore;

/// Au-delà, on refuse plutôt que de figer la fenêtre.
///
/// Un onglet de lecture rend son contenu d'un bloc : deux mégaoctets de texte,
/// c'est déjà une page qui met une seconde à paraître. Le refus est explicite —
/// on dit la taille — parce que « rien ne s'affiche » est le pire des messages.
const MAX: u64 = 2 * 1024 * 1024;

/// De quoi juger qu'un fichier n'est pas du texte.
///
/// L'octet nul, sur le début du fichier. Ce n'est pas une preuve — un UTF-16
/// en contient et reste du texte — mais c'est le signal que tout le monde
/// utilise, et il évite d'afficher un PNG sous forme de caractères de contrôle.
const SNIFF: usize = 8192;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    /// Relatif à la racine, séparateurs en `/`.
    ///
    /// C'est **l'identité de l'onglet** : `./docs/x.md`, `docs\x.md` et le
    /// chemin absolu désignent le même document, et doivent donc ouvrir le même
    /// onglet plutôt que trois.
    pub path: String,
    /// Le nom du fichier, seul. C'est ce que porte l'onglet.
    pub name: String,
    pub text: String,
}

fn root_of(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    held(store)
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("projet inconnu : {project_id}"))
}

/// Le chemin réel, avec la garantie qu'il reste **dans** le projet.
///
/// La vérification porte sur les chemins canoniques des deux côtés : sans ça un
/// lien symbolique posé dans le dépôt sortirait du dépôt sans qu'aucun `..`
/// n'apparaisse dans ce qu'on a lu.
fn inside(root: &Path, asked: &str) -> Result<PathBuf, String> {
    let asked = asked.trim();
    if asked.is_empty() {
        return Err("chemin vide".into());
    }
    let target = {
        let p = Path::new(asked);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        }
    };
    let real_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let real = target
        .canonicalize()
        .map_err(|_| format!("fichier introuvable : {asked}"))?;
    if !real.starts_with(&real_root) {
        return Err("fichier hors du projet".into());
    }
    Ok(real)
}

/// Le chemin relatif, en `/`, quelle que soit la plateforme.
///
/// Il voyage : il est écrit dans la liste des onglets, qui part avec le projet.
/// Un antislash y ferait un onglet illisible sur un Mac.
fn relative(root: &Path, real: &Path) -> String {
    let real_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    real.strip_prefix(&real_root)
        .unwrap_or(real)
        .to_string_lossy()
        .replace('\\', "/")
}

#[tauri::command]
pub fn document_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
) -> Result<Document, String> {
    let root = root_of(&store, &project_id)?;
    let real = inside(&root, &path)?;

    let meta = std::fs::metadata(&real).map_err(|e| format!("lecture impossible : {e}"))?;
    if meta.is_dir() {
        return Err("c'est un dossier".into());
    }
    if meta.len() > MAX {
        return Err(format!(
            "fichier trop gros pour être affiché : {} Ko",
            meta.len() / 1024
        ));
    }

    let bytes = std::fs::read(&real).map_err(|e| format!("lecture impossible : {e}"))?;
    if bytes[..bytes.len().min(SNIFF)].contains(&0) {
        return Err("fichier binaire".into());
    }

    Ok(Document {
        path: relative(&root, &real),
        name: real
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone()),
        // Sans perte : un fichier presque-UTF-8 se lit quand même, avec ses
        // caractères douteux remplacés. Refuser serait pire — c'est justement
        // le fichier qu'on veut regarder pour comprendre ce qui cloche.
        text: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// La frontière tient sur ce qui compte : un `..` qui remonte plus haut que
    /// la racine. C'est la seule chose qu'un chemin venu d'un agent puisse
    /// tenter, et elle doit échouer même quand le fichier visé existe.
    #[test]
    fn un_chemin_qui_remonte_est_refuse() {
        let root = std::env::temp_dir().join("bv-doc-test");
        let inner = root.join("dedans");
        std::fs::create_dir_all(&inner).unwrap();
        std::fs::write(inner.join("ok.md"), "ici").unwrap();
        // Un fichier bien réel, à côté de la racine et non dedans.
        std::fs::write(root.join("dehors.md"), "ailleurs").unwrap();

        assert!(inside(&inner, "ok.md").is_ok());
        assert!(inside(&inner, "../dehors.md").is_err());
    }
}
