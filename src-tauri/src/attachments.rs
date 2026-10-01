//! A conversation's attachments.
//!
//! **We don't send a file to the agent, we give it a path.** It knows how to
//! read the disk — that's even the first thing we granted it. Pasting an image
//! therefore isn't a data transfer but a write followed by a reference.
//!
//! Consequence: a file already on disk is **never copied**. Only what exists
//! nowhere — the clipboard — lands in `.better-vibes/attachments/`.

use crate::held::held;
use tauri::AppHandle;

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const SUB: &str = "attachments";

/// Writes content coming from the clipboard and returns its absolute path.
#[tauri::command(async)]
pub fn attachment_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    name: String,
    bytes: Vec<u8>,
) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("empty attachment".into());
    }
    let root = held(&store)
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;

    let dir = root.join(DIR).join(SUB);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;

    // A readable name, and never a path: what comes from the clipboard must not
    // be able to point at a folder.
    let safe: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' })
        .collect();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("{stamp}-{}", safe.trim_matches('-')));

    std::fs::write(&path, bytes).map_err(|e| format!("cannot write: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// Native file picker. Returns paths, nothing else.
///
/// **`async` is mandatory.** `blocking_pick_*` waits for the human to choose:
/// called on the main thread, the whole application freezes while the dialog is
/// open — including the agents working next door.
#[tauri::command]
pub async fn pick_files(app: AppHandle) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || pick(&app))
        .await
        .unwrap_or_default()
}

fn pick(app: &AppHandle) -> Vec<String> {
    use tauri_plugin_dialog::DialogExt;

    app.dialog()
        .file()
        .set_title("Attach files")
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

/// The extensions we know how to show. The rest stays a name chip: no thumbnail
/// beats a thumbnail that lies.
pub(crate) const SHOWABLE: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

/// Est-ce une image, **au sens de ce qu'on sait décoder** ?
///
/// Un seul endroit répond à ça. `documents` s'en sert pour ne pas traiter un PNG
/// en fichier binaire à refuser, et si la liste ci-dessus gagne un format un
/// jour, l'onglet le montrera sans qu'on ait à s'en souvenir.
pub(crate) fn showable(path: &std::path::Path) -> bool {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    SHOWABLE.contains(&ext.as_str())
}

/// L'image en `data:`, redimensionnée pour tenir dans `max`.
///
/// Sortie de `file_thumb` le jour où un onglet a voulu montrer un fichier du
/// dépôt : deux appelants, un décodeur. Les recopier aurait donné deux listes de
/// formats qui divergent — et elles divergent en silence, sur le format qu'on
/// n'a ajouté que d'un côté.
pub(crate) fn thumb(path: &std::path::Path, max: Option<u32>) -> Result<String, String> {
    let img = image::open(path).map_err(|e| format!("unreadable image: {e}"))?;
    let side = max.unwrap_or(300).clamp(64, 2400);
    // `thumbnail` keeps the aspect ratio inside the box: passing the same
    // value twice bounds the longest side without ever stretching.
    let thumb = img.thumbnail(side, side);
    let mut buf = std::io::Cursor::new(Vec::new());
    thumb
        .write_to(&mut buf, image::ImageFormat::Png)
        .map_err(|e| format!("cannot encode: {e}"))?;
    Ok(format!(
        "data:image/png;base64,{}",
        crate::captures::base64(&buf.into_inner())
    ))
}

/// A thumbnail of an attached file, to see it before sending it.
///
/// Rendered as `data:` rather than through a file URL: that avoids opening disk
/// access from the page for a need that amounts to three hundred pixels wide.
///
/// **`async` is mandatory.** Decoding a multi-megabyte screenshot on the main
/// thread freezes the whole application.
/// `max` bounds the longest side. Absent, three hundred pixels — the chip.
/// The full-size view asks for more, and it's the same path rather than a
/// second command: one decoder, one list of formats, one place to be wrong.
#[tauri::command]
pub async fn file_thumb(path: String, max: Option<u32>) -> Result<String, String> {
    if !showable(std::path::Path::new(&path)) {
        return Err("not an image".into());
    }

    tauri::async_runtime::spawn_blocking(move || thumb(std::path::Path::new(&path), max))
        .await
        .map_err(|e| format!("thumbnail interrupted: {e}"))?
}
