//! Une liste JSON dans `.better-vibes/`, lue et réécrite d'un bloc.
//!
//! Trois modules — signets, sujets, conversations — portaient le même trio
//! `path` / `load` / `save`, copié à l'identique. Le voici une fois.
//!
//! **Et le verrou qui manquait.** Chacun de ces fichiers se modifie en trois
//! temps : lire, changer, réécrire. L'interface le fait depuis ses commandes,
//! le serveur MCP depuis ses propres fils — un fork demandé par l'agent écrit
//! `conversations.json` pendant qu'un onglet se renomme. `fsx::write_atomic`
//! garantit que chaque écriture est entière, pas que la seconde a vu la
//! première : le perdant réécrivait la liste telle qu'il l'avait lue, et ce
//! que l'autre venait d'ajouter disparaissait sans un mot. Un verrou par
//! chemin, tenu de la lecture à l'écriture, et le problème n'existe plus.
//!
//! Le verrou est **en mémoire, pour ce processus**. Il ne protège pas d'un
//! second better-vibes ni d'un éditeur de texte — mais `single-instance`
//! garantit déjà le premier cas, et le second est un geste humain.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{de::DeserializeOwned, Serialize};

use crate::held::held;
use crate::projects::SharedStore;

pub const DIR: &str = ".better-vibes";

/// `<racine du projet>/.better-vibes/<file>`.
pub fn path_in(store: &SharedStore, project_id: &str, file: &str) -> Result<PathBuf, String> {
    Ok(crate::projects::root_of(store, project_id)?.join(DIR).join(file))
}

/// La liste, ou rien : un fichier absent ou illisible vaut une liste vide.
///
/// Illisible, c'est volontaire côté lecture — on ne refuse pas d'ouvrir
/// l'atelier pour une virgule — et c'est ce qui rend le verrou nécessaire côté
/// écriture : une liste vide réécrite par-dessus une liste pleine, c'est
/// exactement ce qu'on ne veut pas faire sans l'avoir vue.
pub fn read<T: DeserializeOwned>(path: &Path) -> Vec<T> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<T>>(&raw).ok())
        .unwrap_or_default()
}

pub fn write<T: Serialize>(path: &Path, list: &[T]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(path, body).map_err(|e| format!("cannot write: {e}"))
}

/// Le verrou d'un chemin, le même pour toute l'application.
///
/// Un `Mutex` par fichier, créé à la première demande et jamais rendu : il y
/// en a une poignée par projet ouvert, et les garder évite d'avoir à tenir un
/// compte de références pour savoir quand les lâcher.
fn lock_of(path: &Path) -> &'static Mutex<()> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, &'static Mutex<()>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(Default::default);
    held(map)
        .entry(path.to_path_buf())
        .or_insert_with(|| Box::leak(Box::new(Mutex::new(()))))
}

/// Tenir le fichier le temps d'un lire-modifier-écrire fait ailleurs.
///
/// Pour ce qui n'est pas une liste — une tâche, un fichier par tâche — et qui
/// garde donc son propre format. Le garde vit le temps de la variable qui le
/// reçoit : `let _held = jsonfile::hold(&path);` au début de la commande.
pub fn hold(path: &Path) -> MutexGuard<'static, ()> {
    held(lock_of(path))
}

/// Lire, modifier, réécrire — sous le verrou du fichier.
///
/// `f` rend `true` si elle a changé quelque chose : sinon on ne réécrit pas,
/// et la liste repart telle qu'elle a été lue. Un fichier réécrit à l'identique
/// n'est pas une erreur, c'est un `rename` et une date de modification pour
/// rien.
pub fn update<T>(path: &Path, f: impl FnOnce(&mut Vec<T>) -> bool) -> Result<Vec<T>, String>
where
    T: DeserializeOwned + Serialize,
{
    let _held = hold(path);
    let mut list = read(path);
    if f(&mut list) {
        write(path, &list)?;
    }
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bv-jsonfile-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("list.json")
    }

    #[test]
    fn absent_vaut_vide_et_update_cree_le_dossier() {
        let path = scratch("absent");
        assert!(read::<String>(&path).is_empty());
        let out = update(&path, |l: &mut Vec<String>| {
            l.push("a".into());
            true
        })
        .unwrap();
        assert_eq!(out, vec!["a".to_string()]);
        assert_eq!(read::<String>(&path), vec!["a".to_string()]);
    }

    /// `false` ne touche pas au disque, même si la liste en mémoire a bougé.
    #[test]
    fn sans_changement_on_ne_reecrit_pas() {
        let path = scratch("untouched");
        write(&path, &["a".to_string()]).unwrap();
        let out = update(&path, |l: &mut Vec<String>| {
            l.push("b".into());
            false
        })
        .unwrap();
        assert_eq!(out.len(), 2, "la liste rendue est celle de la fermeture");
        assert_eq!(read::<String>(&path), vec!["a".to_string()], "le fichier, non");
    }

    /// Le cas qui a motivé le module : deux fils ajoutent chacun un élément,
    /// et les deux éléments sont là à la fin.
    #[test]
    fn deux_fils_n_ecrasent_pas_l_un_l_autre() {
        let path = scratch("race");
        write::<String>(&path, &[]).unwrap();
        let hands: Vec<_> = (0..8)
            .map(|i| {
                let path = path.clone();
                std::thread::spawn(move || {
                    for j in 0..10 {
                        update(&path, |l: &mut Vec<String>| {
                            l.push(format!("{i}-{j}"));
                            true
                        })
                        .unwrap();
                    }
                })
            })
            .collect();
        for h in hands {
            h.join().unwrap();
        }
        assert_eq!(read::<String>(&path).len(), 80);
    }

    /// Un fichier cassé se lit vide, et c'est connu — mais `update` ne doit
    /// pas en profiter pour écraser ce qu'il n'a pas su lire sans avoir été
    /// appelé pour écrire.
    #[test]
    fn illisible_se_lit_vide() {
        let path = scratch("broken");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{ pas du json").unwrap();
        assert!(read::<String>(&path).is_empty());
        update(&path, |_: &mut Vec<String>| false).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ pas du json");
    }
}
