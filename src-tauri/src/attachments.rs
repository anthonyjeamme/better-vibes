//! A conversation's attachments.
//!
//! **We don't send a file to the agent, we give it a path.** It knows how to
//! read the disk — that's even the first thing we granted it. Pasting an image
//! therefore isn't a data transfer but a write followed by a reference.
//!
//! Consequence: a file already on disk is **never copied**. Only what exists
//! nowhere — the clipboard — lands in `.better-vibes/attachments/`.

use crate::held::held;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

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
///
/// `conversation` : celle où l'agent a écrit ce chemin — son dossier de travail
/// et ses fichiers temporaires servent à le retrouver, voir `find`.
#[tauri::command]
pub async fn file_thumb(
    app: AppHandle,
    path: String,
    max: Option<u32>,
    project_id: Option<String>,
    conversation: Option<String>,
) -> Result<String, String> {
    if !showable(Path::new(&path)) {
        return Err("not an image".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let places = match &project_id {
            Some(id) => Places::of(&app, id, conversation.as_deref())?,
            None => Places::default(),
        };
        let file = find(&places, &path).ok_or(MISSING)?;
        thumb(&file, max)
    })
    .await
    .map_err(|e| format!("thumbnail interrupted: {e}"))?
}

/// Ce que rend une image absente — un mot que la page reconnaît, pour dessiner
/// « introuvable » plutôt qu'un lien mort.
const MISSING: &str = "missing";

/// Où un chemin écrit par un agent peut mener.
#[derive(Default)]
pub(crate) struct Places {
    root: PathBuf,
    /// Le dossier où tourne la conversation : la racine, ou un sous-dossier.
    cwd: PathBuf,
    /// Les dossiers temporaires de **cette** session, hors du projet.
    temp: Vec<PathBuf>,
}

impl Places {
    fn of(app: &AppHandle, project_id: &str, conversation: Option<&str>) -> Result<Self, String> {
        let root = crate::projects::root_of(&app.state::<SharedStore>(), project_id)?;
        let Some(key) = conversation else {
            return Ok(Self { cwd: root.clone(), root, temp: Vec::new() });
        };
        let cwd = crate::agent::cwd_for(app, project_id, key)
            .map(|(_, dir)| PathBuf::from(dir))
            .unwrap_or_else(|_| root.clone());
        let temp = crate::agent::session_of(app, key)
            .map(|id| session_temp(&std::env::temp_dir().join("claude"), &id))
            .unwrap_or_default();
        Ok(Self { root, cwd, temp })
    }

    /// Le fichier peut-il partir vers le téléphone ? Voir `inside`.
    fn sendable(&self, path: &Path) -> bool {
        inside(&self.root, path) || self.temp.iter().any(|t| inside(t, path))
    }
}

/// Les dossiers temporaires d'une session : Claude Code range les siens dans
/// `<temp>/claude/<dossier>/<session>/`. La session n'est jamais qu'un nom.
fn session_temp(base: &Path, session: &str) -> Vec<PathBuf> {
    if session.is_empty() || !session.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Vec::new();
    }
    subdirs(base).into_iter().map(|d| d.join(session)).filter(|d| d.is_dir()).collect()
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect()
}

/// Un chemin tel qu'un agent l'écrit, ramené à un fichier qui existe.
///
/// Tel quel d'abord, puis ses `%20` décodés : un lien Markdown en porte, un nom
/// de fichier aussi, parfois.
pub(crate) fn find(places: &Places, raw: &str) -> Option<PathBuf> {
    let raw = raw.trim();
    let mut bare = raw.strip_prefix("file://").unwrap_or(raw);
    // `/C:/…` : ce qui reste de `file:///C:/…`.
    if let [b'/', drive, b':', ..] = bare.as_bytes() {
        if drive.is_ascii_alphabetic() {
            bare = &bare[1..];
        }
    }
    find_plain(places, bare).or_else(|| find_plain(places, &decoded(bare)?))
}

/// Les `%20` d'une adresse, décodés. `None` s'il n'y en a pas.
fn decoded(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let mut rest = s.as_bytes();
    while let [b, tail @ ..] = rest {
        let hex = |i: usize| tail.get(i).and_then(|c| (*c as char).to_digit(16));
        rest = match (b, hex(0), hex(1)) {
            (b'%', Some(h), Some(l)) => {
                out.push((h * 16 + l) as u8);
                &tail[2..]
            }
            _ => {
                out.push(*b);
                tail
            }
        };
    }
    (out.len() != s.len()).then(|| String::from_utf8(out).ok()).flatten()
}

/// Dans l'ordre : absolu ; depuis le dossier de la conversation ; depuis la
/// racine ; depuis un seul de ses dossiers (l'agent a pu changer de dossier en
/// route) ; enfin là où les agents rangent leurs images. **Deux fichiers
/// différents possibles, c'est aucun** : mieux vaut « introuvable » que la
/// mauvaise image.
fn find_plain(places: &Places, raw: &str) -> Option<PathBuf> {
    let there = |p: PathBuf| p.is_file().then_some(p);
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        return there(path);
    }
    // `/c/Users/…` : la même chose, écrite par un shell Git Bash.
    #[cfg(windows)]
    if let [b'/', drive, b'/', ..] = raw.as_bytes() {
        if drive.is_ascii_alphabetic() {
            if let Some(p) = there(PathBuf::from(format!("{}:{}", *drive as char, &raw[2..]))) {
                return Some(p);
            }
        }
    }
    if places.root.as_os_str().is_empty() {
        return there(path);
    }
    // Une barre en tête ferait oublier la racine à `join`.
    let rel = raw.trim_start_matches("./").trim_start_matches(".\\").trim_start_matches(['/', '\\']);
    if rel.is_empty() {
        return None;
    }
    if let Some(p) = there(places.cwd.join(rel)).or_else(|| there(places.root.join(rel))) {
        return Some(p);
    }

    let wanted: Vec<String> = rel.split(['/', '\\']).filter(|s| *s != ".").map(str::to_lowercase).collect();
    if wanted.iter().any(|s| s == "..") {
        return None;
    }
    if wanted.len() > 1 {
        let below = subdirs(&places.root)
            .into_iter()
            .chain(subdirs(&places.root.join("worktrees")))
            .filter_map(|d| there(d.join(rel)))
            .collect();
        if let Some(p) = only(below) {
            return Some(p);
        }
    }

    let mut found = Vec::new();
    let mut left = SEARCH_MAX;
    for dir in &places.temp {
        search(dir, &wanted, SEARCH_DEPTH, &mut left, &mut found);
    }
    let mut bases = vec![&places.cwd];
    if places.cwd != places.root {
        bases.push(&places.root);
    }
    let repo = crate::layout::Layout::of(&places.root).repo_dir();
    if !bases.contains(&&repo) {
        bases.push(&repo);
    }
    for base in bases {
        for dir in IMAGE_DIRS {
            search(&base.join(dir), &wanted, SEARCH_DEPTH, &mut left, &mut found);
        }
    }
    // Arrêtée avant la fin, la recherche ne sait pas si l'image est la seule.
    if left == 0 {
        return None;
    }
    only(found)
}

/// Là où les agents, les captures et les process écrivent des images.
const IMAGE_DIRS: [&str; 5] =
    [".better-vibes/captures", ".better-vibes/attachments", ".better-vibes/runs", "captures", "runs"];
const SEARCH_DEPTH: usize = 6;
/// Des entrées de dossier : de quoi couvrir des mois de captures sans figer.
const SEARCH_MAX: usize = 20_000;

/// Les fichiers sous `dir` dont le chemin finit par `wanted`, sans la casse.
fn search(dir: &Path, wanted: &[String], depth: usize, left: &mut usize, found: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if *left == 0 {
            return;
        }
        *left -= 1;
        let Ok(kind) = e.file_type() else { continue };
        let path = e.path();
        if kind.is_dir() {
            let name = e.file_name();
            if depth > 0 && name != "node_modules" && name != ".git" && name != "target" {
                search(&path, wanted, depth - 1, left, found);
            }
        } else if kind.is_file()
            && path
                .components()
                .rev()
                .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
                .take(wanted.len())
                .eq(wanted.iter().rev().cloned())
        {
            found.push(path);
        }
    }
}

/// Le seul candidat — des copies à l'octet près n'en font qu'un.
fn only(found: Vec<PathBuf>) -> Option<PathBuf> {
    let mut rest = found.into_iter();
    let first = rest.next()?;
    let mut bytes = None;
    for other in rest {
        let size = |p: &Path| std::fs::metadata(p).map(|m| m.len()).ok();
        if size(&first) != size(&other) {
            return None;
        }
        let mine = bytes.get_or_insert_with(|| std::fs::read(&first).ok());
        if mine.is_none() || *mine != std::fs::read(&other).ok() {
            return None;
        }
    }
    Some(first)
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
    app: AppHandle,
    project_id: String,
    path: String,
    bytes: bool,
    conversation: Option<String>,
) -> Result<Option<PhoneImage>, String> {
    if !showable(Path::new(&path)) {
        return Err("not an image".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let places = Places::of(&app, &project_id, conversation.as_deref())?;
        let Some(path) = find(&places, &path) else {
            return Ok(None);
        };
        let Some(key) = phone_key(&path) else {
            return Ok(None);
        };
        if !places.sendable(&path) {
            return Err(OUTSIDE.into());
        }
        let data = if bytes { crate::captures::base64(&phone_jpeg(&path)?) } else { String::new() };
        Ok(Some(PhoneImage { key, data }))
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
/// ce qui est déjà dans le dépôt, ou dans le dossier temporaire que l'agent de
/// cette conversation a reçu pour y écrire (`Places::sendable`).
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

    #[test]
    fn finds_what_an_agent_names() {
        let base = std::env::temp_dir().join(format!("bv-find-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let root = base.join("projet");
        let put = |p: &str, text: &str| {
            let f = base.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(&f, text).unwrap();
            f
        };
        let ici = put("projet/worktrees/w/shots/ici.png", "wt");
        put("projet/shots/ici.png", "racine");
        let racine = put("projet/shots/racine.png", "r");
        let capture = put("projet/.better-vibes/captures/x/foo.png", "foo");
        let run = put("projet/.better-vibes/runs/t/rendu.png", "run");
        put("projet/.better-vibes/captures/a/deux.png", "1");
        put("projet/.better-vibes/captures/b/deux.png", "2");
        put("projet/.better-vibes/captures/a/copie.png", "=");
        put("projet/.better-vibes/captures/b/copie.png", "=");
        let espace = put("projet/shots/un deux.png", "e");
        let depot = put("projet/app/out/d.png", "d");
        put("projet/ailleurs/perdu.png", "p");
        let brouillon = put("tmp/claude/h/abc-1/scratchpad/brouillon.png", "s");
        put("tmp/claude/h/abc-2/scratchpad/autre.png", "s");
        let dehors = put("dehors.png", "o");

        let temp = session_temp(&base.join("tmp/claude"), "abc-1");
        assert_eq!(temp.len(), 1);
        assert!(session_temp(&base.join("tmp/claude"), "..").is_empty());
        let places = Places { cwd: root.join("worktrees/w"), root: root.clone(), temp };
        let same = |raw: &str, want: &Path| {
            let got = find(&places, raw).unwrap_or_else(|| panic!("introuvable : {raw}"));
            assert_eq!(std::fs::canonicalize(got).unwrap(), std::fs::canonicalize(want).unwrap(), "{raw}");
        };
        same("shots/ici.png", &ici);
        same("./shots/racine.png", &racine);
        same(".better-vibes/captures/x/foo.png", &capture);
        same("captures/x/foo.png", &capture);
        same("foo.png", &capture);
        same("FOO.png", &capture);
        same("rendu.png", &run);
        same("out/d.png", &depot);
        same("shots/un%20deux.png", &espace);
        same("brouillon.png", &brouillon);
        same(&dehors.to_string_lossy(), &dehors);
        same(&format!("file:///{}", dehors.to_string_lossy().replace('\\', "/").trim_start_matches('/')), &dehors);
        assert!(find(&places, "copie.png").is_some());
        for absent in ["deux.png", "autre.png", "perdu.png", "rien.png", "x/rien.png", "../../x/foo.png", "/"] {
            assert_eq!(find(&places, absent), None, "{absent}");
        }
        assert!(places.sendable(&capture) && places.sendable(&brouillon));
        assert!(!places.sendable(&dehors));
        assert!(!places.sendable(&base.join("tmp/claude/h/abc-2/scratchpad/autre.png")));
        std::fs::remove_dir_all(&base).ok();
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
