//! Les documents du projet : lus, écrits, créés.
//!
//! **Le manque qu'il comble.** Un agent écrit « la spec est dans
//! `docs/profils-visiteurs.md` », et ce chemin n'est qu'un mot. Le fichier a été
//! écrit sous nos yeux, ses diffs défilent dans le fil, et il n'existe aucune
//! façon de le *lire*. On sortait de l'outil pour ouvrir ce que l'outil venait
//! de produire. Puis l'inverse : un document rédigé ailleurs — une discussion
//! sur claude.ai, une note d'un collègue — n'avait aucune porte pour entrer
//! dans le projet.
//!
//! **Pas de registre, et c'est la décision qui compte.** Déclarer quelque part
//! la liste des documents du projet serait un second exemplaire de ce que git
//! tient déjà, et il se désynchroniserait au premier fichier ajouté sans être
//! déclaré. Le dépôt *est* le catalogue. Il n'y a donc rien à formaliser :
//! seulement une lecture, une écriture, et un dossier où regarder.
//!
//! **Ce dossier est `docs/`**, et il n'est pas configurable. C'est l'endroit
//! que les humains utilisent déjà, git le versionne, un agent l'y trouve sans
//! qu'on lui dise rien. Un réglage n'aurait ajouté qu'une question à poser à
//! chaque projet pour une réponse qui aurait été celle-là. Lister la racine
//! entière était l'autre option : quatre mille fichiers ne rentrent pas dans un
//! choix, et un catalogue qu'on ne peut pas parcourir n'est pas un catalogue.
//! Ce qui vit ailleurs reste ouvrable — par son chemin, comme avant.
//!
//! **Confinée**, parce que le chemin vient d'un agent. C'est du texte produit
//! par un modèle : `../../.ssh/id_rsa` est un chemin parfaitement valide, et
//! rien dans le fil ne dirait qu'il a été suivi. La racine du projet est donc
//! une frontière vérifiée après résolution des liens, pas avant.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::held::held;
use crate::notes::{from_disk, to_disk};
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

/// Le dossier qu'on parcourt, et le seul.
const HOME: &str = "docs";

/// Jusqu'où on descend dans `docs/`.
///
/// Une documentation s'organise en sous-dossiers — `docs/api/`, `docs/adr/` —
/// et s'arrêter au premier niveau les rendrait invisibles. Quatre étages
/// suffisent à toutes celles qu'on a vues, et bornent le parcours d'un dossier
/// où quelqu'un aurait posé un `node_modules` par accident.
const DEPTH: usize = 4;

/// Ce qu'on appelle un document.
///
/// Du markdown, et rien d'autre. Pas parce qu'on ne saurait pas afficher le
/// reste — `document_read` lit n'importe quel texte — mais parce que la liste
/// est un endroit où l'on *choisit* : y mettre les `.json` de configuration et
/// les `.svg` d'un dossier de documentation, c'est noyer les trois pages qu'on
/// venait chercher.
const KEEP: [&str; 3] = ["md", "markdown", "mdx"];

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
    /// Ce fichier est une image : `text` est vide, et il n'y a rien à lire —
    /// il y a à *voir*. L'onglet demande alors les pixels par `document_image`.
    ///
    /// Un drapeau plutôt que l'image elle-même : `document_read` est appelé une
    /// fois pour ouvrir l'onglet **et** une fois par le cadre qui l'affiche, et
    /// faire voyager trois mégaoctets de base64 pour la première n'aurait servi
    /// à personne.
    pub image: bool,
    /// La date de dernière écriture, en millisecondes.
    ///
    /// Elle voyage jusqu'à l'éditeur et revient avec l'enregistrement : c'est
    /// **la seule chose qui empêche d'écraser en silence** ce qu'un agent a
    /// écrit pendant qu'on tapait. Voir `document_write`.
    pub stamp: u64,
}

/// Un document dans la liste : ce qu'il faut pour le choisir, pas pour le lire.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    pub path: String,
    pub name: String,
    pub stamp: u64,
    pub size: u64,
}

pub(crate) fn root_of(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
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
pub(crate) fn inside(root: &Path, asked: &str) -> Result<PathBuf, String> {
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

/// La date d'écriture en millisecondes, `0` quand le système ne la donne pas.
///
/// Zéro plutôt qu'une erreur : un système de fichiers qui ne date pas ses
/// fichiers ne doit pas empêcher d'en écrire un. On perd alors la garde contre
/// l'écrasement, on ne perd pas l'éditeur.
fn stamp_of(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Où sont les pièces jointes, **vu depuis ce document**.
///
/// Une image collée dans l'éditeur est rangée dans
/// `<racine>/.better-vibes/attachments/`, comme celles des notes et des
/// messages — un seul dossier, sinon on cherche ses captures à trois endroits.
/// Mais le chemin écrit dans le fichier doit être relatif, faute de quoi le
/// document ne montre plus rien une fois le dépôt cloné ailleurs. Depuis
/// `docs/x.md` c'est donc `../.better-vibes/attachments/`, et un étage de plus
/// par sous-dossier.
fn attachments_from(rel: &str) -> String {
    let mut here = "../".repeat(rel.matches('/').count());
    here.push_str(".better-vibes/attachments/");
    here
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

    // **Avant la taille et avant l'octet nul**, et les deux importent. Une photo
    // de quatre mégaoctets n'est pas « trop grosse pour être affichée » : ce qui
    // part à l'écran est un rendu borné, pas le fichier. Et un PNG est plein de
    // zéros — la garde qui protège de l'affichage d'un binaire est exactement ce
    // qui refusait l'image qu'on voulait voir.
    if crate::attachments::showable(&real) {
        return Ok(Document {
            name: real
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| path.clone()),
            path: relative(&root, &real),
            text: String::new(),
            image: true,
            stamp: stamp_of(&meta),
        });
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

    let rel = relative(&root, &real);
    // Sans perte : un fichier presque-UTF-8 se lit quand même, avec ses
    // caractères douteux remplacés. Refuser serait pire — c'est justement
    // le fichier qu'on veut regarder pour comprendre ce qui cloche.
    let text = String::from_utf8_lossy(&bytes).into_owned();

    Ok(Document {
        text: from_disk(&text, &root, &attachments_from(&rel)),
        name: real
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone()),
        image: false,
        stamp: stamp_of(&meta),
        path: rel,
    })
}

/// Les pixels d'une image du projet, en `data:`.
///
/// **Confinée comme le reste** : le chemin passe par `inside` avant d'atteindre
/// le décodeur. `file_thumb` fait la même chose sans frontière, et c'est
/// justifié là-bas — il sert des pièces jointes qui vivent hors du dépôt, sur le
/// bureau de quelqu'un. Ici on ouvre un fichier *du projet*, et le chemin arrive
/// parfois d'un agent.
///
/// `max` borne le plus grand côté. C'est ce qui rend l'onglet payable : une
/// photo d'appareil fait cinq mille pixels de large, et l'écran en montre mille.
#[tauri::command]
pub async fn document_image(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
    max: Option<u32>,
) -> Result<String, String> {
    let root = root_of(&store, &project_id)?;
    let real = inside(&root, &path)?;
    if !crate::attachments::showable(&real) {
        return Err("ce fichier n'est pas une image".into());
    }
    // Décoder hors du fil de l'interface : c'est la raison d'être du `async` de
    // `file_thumb`, et elle vaut mot pour mot ici.
    tauri::async_runtime::spawn_blocking(move || crate::attachments::thumb(&real, max))
        .await
        .map_err(|e| format!("lecture de l'image interrompue : {e}"))?
}

/// Enregistrer un document, **sans écraser ce qu'on n'a pas vu**.
///
/// `stamp` est la date que l'éditeur avait sous les yeux. Si le fichier a été
/// réécrit depuis — un agent qui travaille dessus, un `git pull`, l'autre
/// fenêtre — on refuse au lieu de recouvrir. C'est délibérément la garde la
/// moins chère possible : on ne verrouille rien, on n'interdit à personne
/// d'écrire, on constate. Les notes courent le même risque depuis toujours et
/// ne l'ont jamais dit ; ici on le dit, et c'est tout ce qu'on doit avant que
/// la question de savoir qui édite quoi soit tranchée pour de bon.
///
/// `stamp: 0` passe outre : c'est ce que dit un éditeur qui n'a pas de date
/// (voir `stamp_of`), et un fichier qu'on n'a pas su dater ne doit pas devenir
/// un fichier qu'on ne peut plus enregistrer.
#[tauri::command]
pub fn document_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
    text: String,
    stamp: u64,
) -> Result<u64, String> {
    let root = root_of(&store, &project_id)?;
    let real = inside(&root, &path)?;

    let meta = std::fs::metadata(&real).map_err(|e| format!("écriture impossible : {e}"))?;
    if meta.is_dir() {
        return Err("c'est un dossier".into());
    }
    let seen = stamp_of(&meta);
    if stamp != 0 && seen != 0 && seen != stamp {
        return Err("le fichier a changé sur le disque — rouvre-le avant d'écrire".into());
    }

    let rel = relative(&root, &real);
    let content = to_disk(&text, &root, &attachments_from(&rel));
    crate::fsx::write_atomic(&real, content).map_err(|e| format!("écriture impossible : {e}"))?;

    let after = std::fs::metadata(&real).map_err(|e| format!("écriture impossible : {e}"))?;
    Ok(stamp_of(&after))
}

/// Un nom de fichier tiré du titre.
///
/// Le titre est ce que quelqu'un a tapé ; le nom de fichier est ce que git, un
/// terminal et un agent vont manipuler. On garde les lettres — accents compris,
/// les trois systèmes savent les écrire — et tout le reste devient un tiret,
/// sans jamais en doubler. Un titre qui ne laisse rien retombe sur `document` :
/// mieux vaut un nom fade qu'un fichier qui s'appelle `.md`.
fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.trim().chars() {
        if c.is_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.chars().count() >= 60 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "document".into()
    } else {
        out
    }
}

/// Créer un document, et le rendre ouvert.
///
/// **On ne remplace jamais un fichier existant.** Deux documents peuvent porter
/// le même titre — c'est même banal, « Notes de réunion » — et le second
/// écrasant le premier serait une perte silencieuse. Le nom prend donc un
/// numéro, comme n'importe quel dossier de téléchargements.
///
/// Le titre devient un `# titre` dans le fichier : le document s'ouvre sur
/// quelque chose plutôt que sur du vide, et markdown veut de toute façon un
/// titre en tête.
#[tauri::command]
pub fn document_create(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    title: String,
) -> Result<Document, String> {
    let root = root_of(&store, &project_id)?;
    let home = root.join(HOME);
    std::fs::create_dir_all(&home)
        .map_err(|e| format!("impossible de créer {} : {e}", home.display()))?;

    let base = slug(&title);
    let mut file = home.join(format!("{base}.md"));
    let mut n = 2;
    while file.exists() {
        file = home.join(format!("{base}-{n}.md"));
        n += 1;
    }

    let head = title.trim();
    let text = if head.is_empty() {
        String::new()
    } else {
        format!("# {head}\n\n")
    };
    crate::fsx::write_atomic(&file, text.clone())
        .map_err(|e| format!("création impossible : {e}"))?;

    let stamp = std::fs::metadata(&file).map(|m| stamp_of(&m)).unwrap_or(0);
    Ok(Document {
        path: relative(&root, &file),
        name: file
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        text,
        // Un document qu'on vient de créer est un markdown, jamais une image :
        // il n'y a pas de porte ici pour en créer une.
        image: false,
        stamp,
    })
}

/// Le contenu de `docs/`, du plus récemment touché au plus ancien.
///
/// Par la date et non par le nom : ce qu'on rouvre est presque toujours ce
/// qu'on vient d'écrire, et un ordre alphabétique enterre le document du jour
/// derrière ceux dont le titre commence par un `a`.
///
/// Pas de dossier `docs/` : une liste vide, pas une erreur. Un projet qui n'a
/// pas encore de documentation n'a rien fait de mal, et le premier document
/// créera le dossier.
#[tauri::command]
pub fn document_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Listed>, String> {
    let root = root_of(&store, &project_id)?;
    let mut out = Vec::new();
    walk(&root, &root.join(HOME), 0, &mut out);
    out.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    Ok(out)
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<Listed>) {
    if depth > DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        // Ce qui commence par un point ne se montre pas : `.git`, `.obsidian`,
        // et le jour où quelqu'un range un brouillon dans `docs/.drafts/`, il a
        // dit par le nom qu'il ne voulait pas le voir ici.
        if name.starts_with('.') {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            walk(root, &path, depth + 1, out);
            continue;
        }
        let ext = path
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !KEEP.contains(&ext.as_str()) {
            continue;
        }
        out.push(Listed {
            path: relative(root, &path),
            name,
            stamp: stamp_of(&meta),
            size: meta.len(),
        });
    }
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

    #[test]
    fn un_titre_devient_un_nom_de_fichier() {
        assert_eq!(slug("Profils visiteurs"), "profils-visiteurs");
        // Les séparateurs ne survivent pas : un titre ne choisit pas de dossier.
        assert_eq!(slug("docs/../secret"), "docs-secret");
        assert_eq!(slug("  !!  "), "document");
        assert_eq!(slug("Spécification — v2"), "spécification-v2");
    }

    /// Le préfixe remonte d'autant d'étages que le document en descend, sinon
    /// une capture collée dans `docs/api/x.md` pointe à côté.
    #[test]
    fn les_pieces_jointes_remontent_depuis_le_document() {
        assert_eq!(attachments_from("README.md"), ".better-vibes/attachments/");
        assert_eq!(
            attachments_from("docs/x.md"),
            "../.better-vibes/attachments/"
        );
        assert_eq!(
            attachments_from("docs/api/x.md"),
            "../../.better-vibes/attachments/"
        );
    }
}
