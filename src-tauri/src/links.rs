//! Les adresses qu'on rouvre tout le temps : la console Supabase, le tableau de
//! bord du fournisseur, la maquette.
//!
//! `.better-vibes/links.json`, dans le dépôt (§6) : un nom libre, une adresse
//! libre, rien d'autre. Ce ne sont pas des favoris de l'aperçu — ceux-là vivent
//! dans une page ; ceux-ci appartiennent au projet, et se partagent avec lui.

use serde::{Deserialize, Serialize};

use crate::jsonfile;
use crate::projects::SharedStore;

const FILE: &str = "links.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub id: String,
    pub name: String,
    pub url: String,
}

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    jsonfile::path_in(store, project_id, FILE)
}

/// Lire, modifier, réécrire — sous le verrou du fichier. Voir `jsonfile`.
fn update(
    store: &SharedStore,
    project_id: &str,
    f: impl FnOnce(&mut Vec<Link>) -> bool,
) -> Result<Vec<Link>, String> {
    jsonfile::update(&path(store, project_id)?, f)
}

/// Une adresse sans schéma est presque toujours une adresse web qu'on a tapée
/// sans le `https://`. L'ouverture refuse tout ce qui n'est pas `http(s)` : la
/// compléter ici évite un clic qui ne fait rien.
fn clean_url(url: &str) -> String {
    let url = url.trim();
    if url.is_empty() || url.contains("://") {
        url.to_string()
    } else {
        format!("https://{url}")
    }
}

#[tauri::command(async)]
pub fn links_list(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Link> {
    path(&store, &project_id)
        .map(|p| jsonfile::read(&p))
        .unwrap_or_default()
}

/// Créer ou réécrire : l'interface tire l'identifiant, comme pour les onglets.
#[tauri::command(async)]
pub fn link_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    name: String,
    url: String,
) -> Result<Vec<Link>, String> {
    let url = clean_url(&url);
    if url.is_empty() {
        return Err("adresse vide".into());
    }
    // Sans nom, l'adresse en tient lieu : c'est ce qu'on aurait lu de toute façon.
    let name = match name.trim() {
        "" => url.clone(),
        n => n.to_string(),
    };
    update(&store, &project_id, |list| {
        match list.iter_mut().find(|l| l.id == id) {
            Some(l) => {
                l.name = name;
                l.url = url;
            }
            None => list.push(Link { id, name, url }),
        }
        true
    })
}

#[tauri::command(async)]
pub fn link_remove(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<Vec<Link>, String> {
    update(&store, &project_id, |list| {
        let before = list.len();
        list.retain(|l| l.id != id);
        list.len() != before
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn une_adresse_sans_schema_devient_https() {
        assert_eq!(clean_url("supabase.com/dashboard"), "https://supabase.com/dashboard");
        assert_eq!(clean_url(" http://localhost:3000 "), "http://localhost:3000");
        assert_eq!(clean_url("  "), "");
    }
}
