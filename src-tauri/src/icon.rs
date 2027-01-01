//! A project's icon — **taken from the project**, not configured here.
//!
//! A repository with a visual identity already carries it: a favicon, a logo,
//! its application icon. Asking for it again in a form would mean making it
//! type in what it already has to hand.
//!
//! Two consequences we accept:
//!
//!   - the icon **travels with the folder**. Change machine, clone elsewhere,
//!     open the project on two: it's there, with nothing to synchronise;
//!   - it **follows the project when it changes**. Redo its favicon and its
//!     icon here is redone, with nothing to look after.
//!
//! And one escape hatch: a file in `.better-vibes/` wins over everything else,
//! for projects that have no image or whose image we don't like.

use std::path::{Path, PathBuf};

use crate::layout::Layout;
use crate::projects::SharedStore;
use crate::held::held;

/// Where we look, in order. First found wins.
///
/// The order isn't cosmetic: it goes **from the most intentional to the most
/// incidental**. A file put there on purpose comes before a template favicon,
/// which comes before an image found in an assets folder.
const CANDIDATES: [&str; 18] = [
    // Ours: it settles it, always.
    ".better-vibes/icon.svg",
    ".better-vibes/icon.png",
    ".better-vibes/icon.ico",
    // A Tauri application describes itself better than anything else.
    "src-tauri/icons/128x128.png",
    // The web, in its usual conventions.
    "public/favicon.svg",
    "public/logo.svg",
    "public/icon.svg",
    "public/favicon.png",
    "public/icon.png",
    "public/apple-touch-icon.png",
    "public/favicon.ico",
    // SvelteKit and friends.
    "static/favicon.svg",
    "static/favicon.png",
    "static/favicon.ico",
    // The root, for projects with no public folder.
    "favicon.ico",
    "favicon.png",
    "logo.svg",
    // Our own convention, last: it's a guess.
    "src/assets/logo.svg",
];

/// Past this we don't read. An icon over a megabyte isn't an icon, and putting
/// it in the project list would make it crawl for nothing.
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

/// The icon, and **where it comes from**.
///
/// Provenance matters to the interface: “remove the icon” only makes sense on
/// a chosen icon. Offering the action on a detected one would offer a gesture
/// with no effect.
#[derive(serde::Serialize)]
pub struct ProjectIcon {
    /// The image as `data:`, or nothing.
    pub src: Option<String>,
    /// It was chosen by hand, rather than found in the project.
    pub custom: bool,
}

/// Returns a project's icon.
///
/// **`async` is mandatory.** It's one call per project in a list: on the main
/// thread, opening the window would start with a freeze proportional to the
/// number of projects.
#[tauri::command]
pub async fn project_icon(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<ProjectIcon, String> {
    let none = ProjectIcon { src: None, custom: false };
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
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
    // Le conteneur d'abord, puis le dépôt ; un seul dossier à l'ancienne.
    let mut bases = vec![root.to_path_buf(), Layout::of(root).repo_dir()];
    bases.dedup();
    for (rel, base) in CANDIDATES.iter().flat_map(|rel| bases.iter().map(move |b| (rel, b))) {
        let path: PathBuf = rel.split('/').fold(base.clone(), |p, part| p.join(part));
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_BYTES {
            continue;
        }
        let Some(mime) = mime_of(&path) else { continue };

        // A raster image is scaled down: it will end up in a thirty-pixel chip,
        // and a 180 KB `apple-touch-icon` on every row of the list is paid for
        // in memory for nothing.
        //
        // SVG and ICO go through as they are: the first has no size, and the
        // second the rendering engine can read — decoding it ourselves would
        // cost one more format to bundle.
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

/// The variants of our icon file. We erase them all before writing: two
/// coexisting extensions would let the higher-priority one win silently, and
/// changing the icon would have no visible effect.
const OURS: [&str; 4] = ["icon.svg", "icon.png", "icon.ico", "icon.jpg"];

/// Choisie, l'icône va au dépôt : elle voyage avec lui.
fn ours_dir(root: &Path) -> PathBuf {
    Layout::of(root).shared_dir()
}

fn clear_ours(root: &Path) {
    for dir in [ours_dir(root), Layout::of(root).personal_dir()] {
        for name in OURS {
            let _ = std::fs::remove_file(dir.join(name));
        }
    }
}

/// Choose an image and make it the project's icon.
///
/// We **copy** it into the repository rather than remember a path: an icon
/// pointing at someone's desktop disappears on the first change of machine,
/// and the whole principle was that it travels with the folder.
///
/// **`async` is mandatory.** The native picker waits for a human: opened from
/// the main thread, it freezes the whole application while they choose.
#[tauri::command]
pub async fn project_pick_icon(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<ProjectIcon, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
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
            // Cancelled: we touch nothing and return the current icon.
            return Ok(seen(&root));
        };

        let ext = picked
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        // `jpeg` and `jpg` are the same thing; we keep only one so the list of
        // variants to erase stays short and safe.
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

/// Removes the chosen icon. The project falls back on the one it carries
/// itself — so this isn't “no icon any more”, it's “its own again”.
#[tauri::command]
pub async fn project_clear_icon(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<ProjectIcon, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(ProjectIcon { src: None, custom: false });
    };
    tauri::async_runtime::spawn_blocking(move || {
        clear_ours(&root);
        seen(&root)
    })
    .await
    .map_err(|e| format!("removing the icon was interrupted: {e}"))
}

/// Does the project have a **chosen** icon, as opposed to a detected one?
fn has_custom(root: &Path) -> bool {
    [ours_dir(root), Layout::of(root).personal_dir()]
        .iter()
        .any(|dir| OURS.iter().any(|n| dir.join(n).is_file()))
}
