//! L'icône d'un projet — **prise dans le projet**, pas configurée chez nous.
//!
//! Un dépôt qui a une identité visuelle la porte déjà : une favicon, un logo,
//! l'icône de son application. La lui redemander dans un formulaire serait lui
//! faire saisir ce qu'il a sous la main.
//!
//! Deux conséquences qu'on assume :
//!
//!   - l'icône **voyage avec le dossier**. Change de machine, clone ailleurs,
//!     ouvre le projet à deux : elle est là, sans rien synchroniser ;
//!   - elle **suit le projet quand il change**. Refaire sa favicon refait son
//!     icône ici, sans qu'on ait à s'en occuper.
//!
//! Et une porte de sortie : un fichier dans `.better-vibes/` l'emporte sur
//! tout le reste, pour les projets qui n'ont pas d'image ou dont on n'aime pas
//! celle qu'ils ont.

use std::path::{Path, PathBuf};

use crate::projects::SharedStore;

/// Où l'on regarde, dans l'ordre. Le premier trouvé gagne.
///
/// L'ordre n'est pas cosmétique : il va **du plus intentionnel au plus
/// incident**. Un fichier qu'on a posé exprès passe devant une favicon de
/// gabarit, qui passe devant une image trouvée dans un dossier d'assets.
const CANDIDATES: [&str; 18] = [
    // Le nôtre : il tranche, toujours.
    ".better-vibes/icon.svg",
    ".better-vibes/icon.png",
    ".better-vibes/icon.ico",
    // Une application Tauri se décrit elle-même mieux que n'importe quoi.
    "src-tauri/icons/128x128.png",
    // Le web, dans ses conventions habituelles.
    "public/favicon.svg",
    "public/logo.svg",
    "public/icon.svg",
    "public/favicon.png",
    "public/icon.png",
    "public/apple-touch-icon.png",
    "public/favicon.ico",
    // SvelteKit et consorts.
    "static/favicon.svg",
    "static/favicon.png",
    "static/favicon.ico",
    // La racine, pour les projets sans dossier public.
    "favicon.ico",
    "favicon.png",
    "logo.svg",
    // Notre propre convention, en dernier : c'est une supposition.
    "src/assets/logo.svg",
];

/// Au-delà, on ne lit pas. Une icône de plus d'un mégaoctet n'est pas une
/// icône, et l'embarquer dans la liste des projets la ferait ramer pour rien.
const MAX_BYTES: u64 = 1_048_576;

fn mime_of(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_string_lossy().to_lowercase().as_str() {
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "ico" => Some("image/x-icon"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        _ => None,
    }
}

/// L'icône, et **d'où elle vient**.
///
/// La provenance compte pour l'interface : « retirer l'icône » n'a de sens que
/// sur une icône choisie. Proposer l'action sur une icône détectée offrirait un
/// geste sans effet.
#[derive(serde::Serialize)]
pub struct ProjectIcon {
    /// L'image en `data:`, ou rien.
    pub src: Option<String>,
    /// Elle a été choisie à la main, plutôt que trouvée dans le projet.
    pub custom: bool,
}

/// Rend l'icône d'un projet.
///
/// **`async` obligatoire.** C'est un appel par projet dans une liste : sur le
/// fil principal, ouvrir la fenêtre commencerait par un gel proportionnel au
/// nombre de projets.
#[tauri::command]
pub async fn project_icon(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<ProjectIcon, String> {
    let none = ProjectIcon { src: None, custom: false };
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Ok(none);
    };
    tauri::async_runtime::spawn_blocking(move || seen(&root))
        .await
        .map_err(|e| format!("reading the icon was interrupted: {e}"))
}

fn seen(root: &Path) -> ProjectIcon {
    ProjectIcon {
        src: find(root),
        custom: has_custom(root),
    }
}

fn find(root: &Path) -> Option<String> {
    for rel in CANDIDATES {
        let path: PathBuf = rel.split('/').fold(root.to_path_buf(), |p, part| p.join(part));
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_BYTES {
            continue;
        }
        let Some(mime) = mime_of(&path) else { continue };

        // Une image matricielle est réduite : elle finira dans une pastille de
        // trente pixels, et un `apple-touch-icon` de 180 Ko dans chaque ligne
        // de la liste se paie en mémoire pour rien.
        //
        // Le SVG et l'ICO partent tels quels : le premier n'a pas de taille, et
        // le second, le moteur de rendu sait le lire — le décoder nous
        // coûterait un format de plus à embarquer.
        if mime == "image/png" || mime == "image/jpeg" {
            if let Ok(img) = image::open(&path) {
                let thumb = img.thumbnail(96, 96);
                let mut buf = std::io::Cursor::new(Vec::new());
                if thumb.write_to(&mut buf, image::ImageFormat::Png).is_ok() {
                    return Some(format!(
                        "data:image/png;base64,{}",
                        crate::captures::base64(&buf.into_inner())
                    ));
                }
            }
            continue;
        }

        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        return Some(format!(
            "data:{mime};base64,{}",
            crate::captures::base64(&bytes)
        ));
    }
    None
}

/// Les variantes de notre fichier d'icône. On les efface toutes avant d'écrire :
/// deux extensions coexistantes laisseraient la plus prioritaire gagner en
/// silence, et changer l'icône n'aurait aucun effet visible.
const OURS: [&str; 4] = ["icon.svg", "icon.png", "icon.ico", "icon.jpg"];

fn ours_dir(root: &Path) -> PathBuf {
    root.join(".better-vibes")
}

fn clear_ours(root: &Path) {
    let dir = ours_dir(root);
    for name in OURS {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

/// Choisir une image et en faire l'icône du projet.
///
/// On **copie** dans le dépôt plutôt que de retenir un chemin : une icône qui
/// pointe vers le bureau de quelqu'un disparaît au premier changement de
/// machine, et le principe tenait justement à ce qu'elle voyage avec le
/// dossier.
///
/// **`async` obligatoire.** Le sélecteur natif attend un humain : ouvert depuis
/// le fil principal, il gèle toute l'application le temps du choix.
#[tauri::command]
pub async fn project_pick_icon(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<ProjectIcon, String> {
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Ok(ProjectIcon { src: None, custom: false });
    };

    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;

        let Some(picked) = app
            .dialog()
            .file()
            .set_title("Choose an icon")
            .add_filter("Images", &["svg", "png", "ico", "jpg", "jpeg"])
            .blocking_pick_file()
            .and_then(|f| f.into_path().ok())
        else {
            // Annulé : on ne touche à rien et on rend l'icône actuelle.
            return Ok(seen(&root));
        };

        let ext = picked
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        // `jpeg` et `jpg` sont la même chose ; on n'en garde qu'un pour que la
        // liste des variantes à effacer reste courte et sûre.
        let ext = if ext == "jpeg" { "jpg".to_string() } else { ext };
        if !["svg", "png", "ico", "jpg"].contains(&ext.as_str()) {
            return Err("unsupported image format".into());
        }

        let dir = ours_dir(&root);
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;
        clear_ours(&root);
        std::fs::copy(&picked, dir.join(format!("icon.{ext}")))
            .map_err(|e| format!("cannot copy: {e}"))?;

        Ok(seen(&root))
    })
    .await
    .map_err(|e| format!("choosing the icon was interrupted: {e}"))?
}

/// Retire l'icône choisie. Le projet retombe sur celle qu'il porte lui-même —
/// ce n'est donc pas « plus d'icône », c'est « la sienne à nouveau ».
#[tauri::command]
pub async fn project_clear_icon(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<ProjectIcon, String> {
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Ok(ProjectIcon { src: None, custom: false });
    };
    tauri::async_runtime::spawn_blocking(move || {
        clear_ours(&root);
        seen(&root)
    })
    .await
    .map_err(|e| format!("removing the icon was interrupted: {e}"))
}

/// Le projet a-t-il une icône **choisie**, par opposition à détectée ?
fn has_custom(root: &Path) -> bool {
    let dir = ours_dir(root);
    OURS.iter().any(|n| dir.join(n).is_file())
}
