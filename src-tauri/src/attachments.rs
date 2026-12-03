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
pub async fn file_thumb(
    store: tauri::State<'_, SharedStore>,
    path: String,
    max: Option<u32>,
    project_id: Option<String>,
) -> Result<String, String> {
    let path = resolve(&store, project_id.as_deref(), &path)?;
    if !showable(&path) {
        return Err("not an image".into());
    }
    if !path.is_file() {
        return Err(MISSING.into());
    }

    tauri::async_runtime::spawn_blocking(move || thumb(&path, max))
        .await
        .map_err(|e| format!("thumbnail interrupted: {e}"))?
}

/// Ce que rend une image absente — un mot que la page reconnaît, pour dessiner
/// « introuvable » plutôt qu'un lien mort.
const MISSING: &str = "missing";

/// Un chemin tel qu'un agent l'écrit, ramené à un fichier.
///
/// L'agent écrit `captures/rive2/apres.png` : relatif à **son** dossier, qui
/// est la racine du projet. Sans le projet, un chemin relatif ne désigne rien
/// — on le rend tel quel, et c'est le disque qui dira qu'il n'existe pas.
/// `file://` est toléré : certains agents l'écrivent pour faire « lien ».
pub(crate) fn resolve(
    store: &SharedStore,
    project_id: Option<&str>,
    raw: &str,
) -> Result<std::path::PathBuf, String> {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("file:///") {
        s = rest;
    } else if let Some(rest) = s.strip_prefix("file://") {
        s = rest;
    }
    let p = std::path::PathBuf::from(s);
    if p.is_absolute() {
        return Ok(p);
    }
    match project_id {
        Some(id) => Ok(crate::projects::root_of(store, id)?.join(s.trim_start_matches("./"))),
        None => Ok(p),
    }
}

/// Une image du projet, prête à partir vers le téléphone.
#[derive(serde::Serialize)]
pub struct PhoneImage {
    /// Stable tant que le fichier ne change pas : le même nom dans le seau,
    /// donc pas de second envoi pour une image déjà partie.
    key: String,
    /// Le JPEG, en base64 — un tableau d'octets en JSON pèse quatre fois plus.
    /// Vide quand on n'a demandé que la clé.
    data: String,
}

/// Le côté le plus long qu'on envoie : assez pour lire une capture d'écran sur
/// un téléphone, sans en faire un téléchargement.
const PHONE_SIDE: u32 = 1280;
const PHONE_QUALITY: u8 = 70;

/// La clé d'une image (et, si `bytes`, l'image elle-même, réduite et compressée).
///
/// `None` : le fichier n'existe pas. La clé hache le chemin, la taille et la
/// date : relire une capture refaite au même endroit l'envoie de nouveau, et
/// relire le même fil cent fois ne l'envoie qu'une.
#[tauri::command]
pub async fn image_for_phone(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
    bytes: bool,
) -> Result<Option<PhoneImage>, String> {
    let path = resolve(&store, Some(&project_id), &path)?;
    if !showable(&path) {
        return Err("not an image".into());
    }
    let Some(key) = phone_key(&path) else {
        return Ok(None);
    };
    let root = crate::projects::root_of(&store, &project_id)?;
    if !inside(&root, &path) {
        return Err(OUTSIDE.into());
    }
    if !bytes {
        return Ok(Some(PhoneImage { key, data: String::new() }));
    }
    tauri::async_runtime::spawn_blocking(move || {
        Ok(Some(PhoneImage {
            key,
            data: crate::captures::base64(&phone_jpeg(&path)?),
        }))
    })
    .await
    .map_err(|e| format!("image interrupted: {e}"))?
}

/// Ce que rend une image hors du projet : elle ne part pas vers le téléphone.
const OUTSIDE: &str = "outside project";

/// Le fichier est-il dans le projet — liens et `..` résolus ?
///
/// **La seule porte vers le seau.** L'agent nomme ce qu'il veut, et un texte
/// piégé peut lui faire écrire le chemin d'un scan dans le dossier personnel.
/// Au PC, la vignette ne sort pas de la machine ; vers le téléphone, elle
/// partirait sur Supabase sans que personne l'ait décidé. On n'envoie donc que
/// ce qui est déjà dans le dépôt.
pub(crate) fn inside(root: &std::path::Path, path: &std::path::Path) -> bool {
    match (std::fs::canonicalize(root), std::fs::canonicalize(path)) {
        (Ok(r), Ok(p)) => p.starts_with(r),
        _ => false,
    }
}

/// La clé d'un fichier, `None` s'il n'existe pas.
///
/// FNV-1a sur chemin, taille et date : stable d'une version de Rust à l'autre,
/// contrairement au `DefaultHasher` — une clé qui changerait à la mise à jour
/// renverrait toutes les images.
pub(crate) fn phone_key(path: &std::path::Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let stamp = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut h: u64 = 0xcbf29ce484222325;
    for b in format!("{}|{}|{}", path.to_string_lossy(), meta.len(), stamp).bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    Some(format!("{h:016x}"))
}

/// L'image réduite à `PHONE_SIDE` et ré-encodée en JPEG.
pub(crate) fn phone_jpeg(path: &std::path::Path) -> Result<Vec<u8>, String> {
    let img = image::open(path).map_err(|e| format!("unreadable image: {e}"))?;
    let small = img.thumbnail(PHONE_SIDE, PHONE_SIDE).to_rgb8();
    let mut buf = std::io::Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, PHONE_QUALITY)
        .encode_image(&small)
        .map_err(|e| format!("cannot encode: {e}"))?;
    Ok(buf.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_copy_is_smaller_and_keyed() {
        let dir = std::env::temp_dir().join(format!("bv-phone-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shot.png");
        image::RgbaImage::from_fn(3000, 2000, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        })
        .save(&path)
        .unwrap();

        let key = phone_key(&path).expect("present");
        assert_eq!(key.len(), 16);
        assert_eq!(phone_key(&path), Some(key));
        assert_eq!(phone_key(&dir.join("absent.png")), None);
        assert!(inside(&dir, &path));
        assert!(!inside(&dir.join("sub"), &path));
        let outside = std::env::temp_dir().join(format!("bv-out-{}.png", std::process::id()));
        std::fs::copy(&path, &outside).unwrap();
        assert!(!inside(&dir, &dir.join("..").join(outside.file_name().unwrap())));
        std::fs::remove_file(&outside).ok();

        let jpeg = phone_jpeg(&path).unwrap();
        let back = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((back.width(), back.height()), (1280, 853));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Les vraies captures d'un projet, quand on en désigne un :
    /// `BV_REAL_SHOTS=C:/…/captures/rive2 cargo test real_shots -- --nocapture`.
    #[test]
    fn real_shots() {
        let Ok(dir) = std::env::var("BV_REAL_SHOTS") else { return };
        for e in std::fs::read_dir(dir).unwrap().flatten().take(4) {
            let p = e.path();
            if !showable(&p) {
                continue;
            }
            let before = std::fs::metadata(&p).unwrap().len();
            let jpeg = phone_jpeg(&p).unwrap();
            println!("{} : {} Ko -> {} Ko", p.display(), before / 1024, jpeg.len() / 1024);
        }
    }
}
