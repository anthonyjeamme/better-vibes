//! Les fichiers du projet, à plat, pour qu'on puisse en trouver un.
//!
//! **Ce que `documents` ne pouvait pas faire.** Là-bas, le parcours s'arrête à
//! `docs/`, et la raison est écrite : « quatre mille fichiers ne rentrent pas
//! dans un choix ». Elle vaut toujours pour une liste qu'on déroule à l'œil.
//! Elle ne vaut plus dès qu'on tape : on ne parcourt pas quatre mille noms, on
//! en écarte trois mille neuf cent quatre-vingt-dix-sept en trois lettres. Le
//! catalogue n'est jamais montré entier — il est filtré avant d'être vu.
//!
//! **La liste noire plutôt que `.gitignore`.** `scan::SKIP` existe déjà pour ne
//! pas descendre dans `node_modules` ; l'emprunter garde une seule liste à
//! tenir. Le prix est réel et il faut le dire : un fichier que git ignore mais
//! qui n'est pas dans cette liste — un `.env.local`, un artefact propre au
//! projet — apparaîtra quand même. Lire les `.gitignore` en cascade est un
//! travail à part, pas une option de celui-ci.

use std::path::Path;

use serde::Serialize;
use tauri::State;

use crate::projects::SharedStore;

/// Jusqu'où on descend.
///
/// Plus loin que les quatre étages de `documents` : là-bas on cherchait un
/// document rédigé, ici on cherche n'importe quel fichier du dépôt, et
/// `apps/web/src/components/panels/Foo.tsx` est déjà à six. Huit couvre ce
/// qu'on a vu sans partir dans un dossier de sortie oublié par la liste noire.
const DEPTH: usize = 8;

/// Le plafond, et il n'est pas une opinion sur la taille d'un dépôt.
///
/// C'est ce qui garantit que la commande rend la main : un dossier que la liste
/// noire ne connaît pas — un `.pnpm-store` posé dans le projet — ferait
/// autrement remonter deux cent mille chemins jusqu'à la fenêtre. Au-delà on
/// s'arrête, et `truncated` le dit plutôt que de laisser croire que le fichier
/// cherché n'existe pas.
const MOST: usize = 20_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Files {
    /// Chemins relatifs à la racine, en `/`, triés.
    pub paths: Vec<String>,
    /// Vrai si le plafond a été atteint : ce qu'on rend est incomplet.
    pub truncated: bool,
}

/// Tous les fichiers du projet, chemins relatifs.
///
/// Relus à chaque ouverture de la palette plutôt que gardés : un fichier créé
/// il y a dix secondes — par un agent, le plus souvent — doit être trouvable.
/// Un cache le rendrait invisible jusqu'au prochain démarrage, et personne ne
/// saurait pourquoi.
#[tauri::command]
pub async fn project_files(
    store: State<'_, SharedStore>,
    project: String,
) -> Result<Files, String> {
    let root = crate::documents::root_of(&store, &project)?;
    // Le disque, hors du fil de l'interface : un dépôt froid se lit en
    // centaines de millisecondes, et ce sont des millisecondes de fenêtre gelée.
    tauri::async_runtime::spawn_blocking(move || {
        let mut paths = Vec::new();
        walk(&root, &root, 0, &mut paths);
        let truncated = paths.len() >= MOST;
        paths.sort();
        Files { paths, truncated }
    })
    .await
    .map_err(|e| format!("lecture des fichiers interrompue : {e}"))
}

/// Une entrée d'un dossier : ce qu'il faut pour l'afficher et la déplier.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Le nom seul, celui qu'on lit dans l'arbre.
    pub name: String,
    /// Le chemin depuis la racine, en `/`. C'est l'identité de la ligne.
    pub path: String,
    pub dir: bool,
}

/// Combien d'entrées d'un même dossier on rend.
///
/// `node_modules/.pnpm` en compte des dizaines de milliers, et un arbre qui en
/// pose autant dans la page fige la fenêtre pour un dossier que personne ne
/// lit ligne à ligne.
const WIDE: usize = 2_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub entries: Vec<Entry>,
    /// Vrai si le dossier a plus de `WIDE` entrées : ce qu'on montre est coupé.
    pub truncated: bool,
}

/// Le contenu d'**un** dossier, et de lui seul.
///
/// **Rien n'est caché ici**, contrairement à `project_files` juste au-dessus, et
/// la différence n'est pas une incohérence : une palette est un endroit où l'on
/// *choisit*, donc y noyer trois mille fichiers de `node_modules` détruit le
/// choix ; un arbre est un endroit où l'on *regarde*, et un explorateur qui
/// cache des dossiers fait chercher pendant dix minutes un fichier qui est là.
/// Ça ne coûte rien puisqu'on ne descend que là où quelqu'un a cliqué.
///
/// Un dossier par appel, jamais le sous-arbre : c'est ce qui rend la chose
/// tenable sur un dépôt de n'importe quelle taille.
///
/// `path` vide désigne la racine.
#[tauri::command]
pub async fn project_dir(
    store: State<'_, SharedStore>,
    project: String,
    path: String,
) -> Result<Listing, String> {
    let root = crate::documents::root_of(&store, &project)?;
    let dir = if path.trim().is_empty() {
        root.clone()
    } else {
        crate::documents::inside(&root, &path)?
    };

    tauri::async_runtime::spawn_blocking(move || {
        let mut entries: Vec<Entry> = Vec::new();
        let mut truncated = false;
        let read = std::fs::read_dir(&dir).map_err(|e| format!("lecture impossible : {e}"))?;
        for entry in read.flatten() {
            if entries.len() >= WIDE {
                truncated = true;
                break;
            }
            let Ok(kind) = entry.file_type() else { continue };
            let full = entry.path();
            entries.push(Entry {
                name: entry.file_name().to_string_lossy().to_string(),
                path: full
                    .strip_prefix(&root)
                    .unwrap_or(&full)
                    .to_string_lossy()
                    .replace('\\', "/"),
                // Un lien vers un dossier se déplie comme un dossier : c'est ce
                // qu'il est pour la personne qui regarde. La boucle éventuelle
                // est bornée par le fait qu'on ne descend qu'au clic.
                dir: kind.is_dir()
                    || (kind.is_symlink() && std::fs::metadata(&full).is_ok_and(|m| m.is_dir())),
            });
        }
        // Les dossiers d'abord, puis l'ordre alphabétique sans égard à la casse :
        // sur Windows `README.md` et `readme.md` sont le même voisinage, et un
        // tri brut range les majuscules avant tout le reste.
        entries.sort_by(|a, b| {
            b.dir
                .cmp(&a.dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(Listing { entries, truncated })
    })
    .await
    .map_err(|e| format!("lecture du dossier interrompue : {e}"))?
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
    if depth > DEPTH || out.len() >= MOST {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MOST {
            return;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        // Les dossiers cachés ne sont pas du travail : `.git` pèse, et
        // `.better-vibes` a déjà ses propres surfaces — le tableau, les notes.
        // Un fichier caché à la racine (`.env`, `.gitignore`) reste, lui : on
        // l'édite pour de bon.
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if name.starts_with('.') || crate::scan::SKIP.contains(&name.as_str()) {
                continue;
            }
            walk(root, &entry.path(), depth + 1, out);
        } else if kind.is_file() {
            let path = entry.path();
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(rel);
        }
        // Les liens ne sont suivis ni dans un sens ni dans l'autre : un lien
        // vers un dossier parent fait tourner le parcours en rond, et la
        // profondeur ne suffirait pas à l'arrêter avant plusieurs milliers
        // d'entrées.
    }
}
