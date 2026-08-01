//! Les pièces jointes d'une conversation.
//!
//! **On n'envoie pas de fichier à l'agent, on lui donne un chemin.** Il sait
//! lire le disque — c'est même la première chose qu'on lui a accordée. Coller
//! une image ne se traduit donc pas par un transport de données mais par une
//! écriture suivie d'une référence.
//!
//! Conséquence : un fichier déjà sur le disque n'est **jamais copié**. Seul ce
//! qui n'existe nulle part — le presse-papiers — atterrit dans
//! `.better-vibes/attachments/`.

use tauri::AppHandle;

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const SUB: &str = "attachments";

/// Écrit un contenu venu du presse-papiers et rend son chemin absolu.
#[tauri::command]
pub fn attachment_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    name: String,
    bytes: Vec<u8>,
) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("empty attachment".into());
    }
    let root = store
        .lock()
        .unwrap()
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;

    let dir = root.join(DIR).join(SUB);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;

    // Un nom lisible, et jamais un chemin : ce qui vient du presse-papiers ne
    // doit pas pouvoir désigner un dossier.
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

/// Sélecteur natif de fichiers. Rend des chemins, rien d'autre.
///
/// **`async` obligatoire.** `blocking_pick_*` attend que l'humain ait choisi :
/// appelé sur le fil principal, toute l'application est gelée pendant que la
/// boîte est ouverte — y compris les agents qui travaillent à côté.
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

/// Les extensions qu'on sait montrer. Le reste reste une pastille de nom :
/// mieux vaut pas de vignette qu'une vignette qui ment.
const SHOWABLE: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

/// Une vignette d'un fichier joint, pour la voir avant de l'envoyer.
///
/// Rendue en `data:` plutôt que par une URL de fichier : ça évite d'ouvrir un
/// accès au disque depuis la page pour un besoin qui se résume à trois cents
/// pixels de large.
///
/// **`async` obligatoire.** Décoder une capture d'écran de plusieurs mégaoctets
/// sur le fil principal gèle toute l'application.
#[tauri::command]
pub async fn file_thumb(path: String) -> Result<String, String> {
    let ext = std::path::Path::new(&path)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if !SHOWABLE.contains(&ext.as_str()) {
        return Err("not an image".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let img = image::open(&path).map_err(|e| format!("unreadable image: {e}"))?;
        let thumb = img.thumbnail(300, 200);
        let mut buf = std::io::Cursor::new(Vec::new());
        thumb
            .write_to(&mut buf, image::ImageFormat::Png)
            .map_err(|e| format!("cannot encode: {e}"))?;
        Ok(format!(
            "data:image/png;base64,{}",
            crate::captures::base64(&buf.into_inner())
        ))
    })
    .await
    .map_err(|e| format!("thumbnail interrupted: {e}"))?
}
