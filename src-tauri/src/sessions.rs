//! Finding the conversations already held in this folder.
//!
//! This is the `claude --resume` we wanted to remove — except we'd removed it
//! by no longer using it, not by replacing it. The sessions exist, on disk, and
//! nothing let you reopen them.
//!
//! **We read Claude Code's storage, we never write to it.** It's an internal
//! format: it can change without warning, so any read that fails returns an
//! empty list rather than an error. Losing the list is an annoyance; blocking
//! a tab from opening would be a failure.

use std::collections::HashMap;

use serde::Serialize;

use crate::projects::SharedStore;
use crate::held::held;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastSession {
    /// The session id, which is also the file name.
    pub id: String,
    /// Last activity, taken from the file — so it's free.
    pub started: String,
    /// The tab's name when the session was ours, Claude Code's otherwise.
    /// See `titles`.
    pub title: String,
    /// The start of the first human message — enough to recognise it.
    pub preview: String,
    /// The thread's size, in bytes. Free, and it's the marker that tells a big
    /// work session from a two-message exchange.
    pub size: u64,
    /// Where the session comes from: `"cli"` for the terminal, `"sdk"` for what
    /// we create through the ACP adapter.
    ///
    /// The distinction isn't cosmetic: `claude --resume` shows **only** the
    /// terminal's sessions. Without this marker, the list here and the list
    /// there look like they contradict each other when they merely filter
    /// differently.
    pub origin: String,
    /// What the thread was for, **from our point of view**: `"conversation"` for
    /// an exchange, `"work"` for an execution thread — task resolution, a
    /// session, titling.
    ///
    /// An execution thread has no interlocutor and you don't come back to it:
    /// offering it for resuming helps nobody, it lengthens the list and drowns
    /// the real conversations. Empty when the thread doesn't come from us — we
    /// don't presume what a terminal thread was.
    pub kind: String,
    /// Le dossier d'où la session a été lancée, **relatif à la racine** et en
    /// `/`. Vide pour la racine elle-même.
    ///
    /// Une session lancée au terminal depuis `research/` vit sous ce dossier-là
    /// chez Claude Code : c'est le seul endroit où `session/load` saura la
    /// retrouver. Le montrer dit aussi pourquoi elle se rouvre ailleurs.
    pub dir: String,
    /// Mise en favori par l'humain. Voir `marks`.
    pub star: bool,
    /// Le groupe où l'humain l'a rangée, vide sinon. Voir `marks`.
    pub group: String,
}

/// How a path is encoded into a folder name, the way Claude Code does it:
/// anything that isn't a letter, a digit or a dash becomes a dash.
pub fn encode(path: &std::path::Path) -> String {
    path.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect()
}

pub fn home() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
}

/// How many lines we agree to read in a session file.
///
/// A work thread runs to tens of megabytes. We only need the title and the
/// first message: reading them whole for that would cost seconds per session,
/// and **the date comes from the filesystem**, not from the content.
const MAX_LINES: usize = 400;

/// Enough to recognise a session, without reading it whole.
fn describe(path: &std::path::Path) -> Option<PastSession> {
    use std::io::BufRead;

    let id = path.file_stem()?.to_string_lossy().to_string();

    // Last activity: free, and it's the one we want — “3 h ago” is about the
    // last time it was touched, not the first message.
    let meta = path.metadata().ok();
    let started = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis().to_string())
        .unwrap_or_default();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);

    let file = std::fs::File::open(path).ok()?;
    let mut preview = String::new();
    let mut title = String::new();
    let mut origin = String::new();
    let mut cwd = String::new();

    for line in std::io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .take(MAX_LINES)
    {
        if !title.is_empty() && !preview.is_empty() && !cwd.is_empty() {
            break;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(|c| c.as_str()) {
                cwd = c.to_string();
            }
        }
        match v.get("type").and_then(|t| t.as_str()) {
            // Claude Code names its own sessions: might as well use that rather
            // than make one up on our side.
            Some("ai-title") => {
                if let Some(t) = v.get("aiTitle").and_then(|t| t.as_str()) {
                    title = t.trim().to_string();
                }
                continue;
            }
            Some("user") => {}
            _ => continue,
        }
        if !preview.is_empty() {
            continue;
        }

        let text = spoken(v.pointer("/message/content"));
        let text = text.trim();
        // Messages injected by the tooling don't describe the session.
        if text.is_empty() || text.starts_with('<') {
            continue;
        }
        preview = text.chars().take(160).collect();
        if let Some(e) = v.get("entrypoint").and_then(|e| e.as_str()) {
            origin = if e.starts_with("sdk") { "sdk" } else { "cli" }.to_string();
        }
    }

    (!preview.is_empty() || !title.is_empty()).then_some(PastSession {
        id,
        started,
        title,
        preview,
        size,
        origin,
        kind: String::new(),
        // Absolu ici : seul `sessions_list` connaît la racine pour le rendre
        // relatif.
        dir: cwd,
        star: false,
        group: String::new(),
    })
}

/// Le chemin de `cwd` relatif à `root`, en `/` — `None` s'il en sort.
///
/// Sous Windows la casse ne compte pas, et elle varie pour de vrai : `c:\` tapé
/// au terminal, `C:\` dans la liste des projets. On compare donc composant par
/// composant, sans elle.
pub fn relative(root: &std::path::Path, cwd: &std::path::Path) -> Option<String> {
    let name = |c: std::path::Component| {
        let s = c.as_os_str().to_string_lossy().to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    let mut rest = cwd.components();
    for part in root.components() {
        if name(rest.next()?) != name(part) {
            return None;
        }
    }
    Some(
        rest.map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

/// Le dossier d'où une session a été lancée, lu dans son propre fichier.
///
/// **C'est le fichier qui fait foi, pas nous.** Une session née au terminal
/// dans `research/` n'a jamais eu de pointeur chez nous ; et le nom du dossier
/// de rangement ne se décode pas — `-` y remplace aussi bien `\` que `_`.
/// Chaque ligne de Claude Code porte son `cwd` en clair : on prend le premier.
pub fn session_cwd(root: &std::path::Path, id: &str) -> Option<std::path::PathBuf> {
    use std::io::BufRead;
    let file = std::fs::File::open(find_session(root, id)?).ok()?;
    std::io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .take(MAX_LINES)
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(&l).ok())
        .find_map(|v| v.get("cwd").and_then(|c| c.as_str()).map(std::path::PathBuf::from))
}

/// **Un seul titre pour un fil : celui de l'onglet.**
///
/// Claude Code nomme ses sessions de son côté, et on affichait ce nom-là dans
/// la liste des fils à reprendre — pendant que l'onglet portait le nôtre, celui
/// que Haiku propose au premier message et que `/rename` corrige. Le même fil
/// avait deux noms selon l'endroit où on le cherchait.
///
/// On retient donc le titre de l'onglet par session, dans la configuration de
/// l'application à côté de `sessions.json` : il doit survivre à l'onglet, et
/// ce n'est pas du travail à versionner. On n'écrit jamais dans les fichiers
/// de Claude Code ; son nom reste celui des sessions nées au terminal.
fn titles_file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("session-titles.json"))
}

fn titles(app: &tauri::AppHandle) -> HashMap<String, String> {
    titles_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Un titre qui nomme quelque chose : ni vide, ni celui d'un onglet neuf.
fn named(title: &str) -> Option<&str> {
    let t = title.trim();
    (!t.is_empty() && t != "Untitled").then_some(t)
}

/// Laisse à la session d'un onglet le titre qu'il porte.
///
/// Appelé quand le titre change et quand l'onglet s'en va. Un onglet dont la
/// session n'est pas encore ouverte n'a rien à laisser : `sessions_list` lit
/// alors le titre directement sur l'onglet, tant qu'il existe.
pub fn stamp(app: &tauri::AppHandle, project_id: &str, conversation: &str) {
    use tauri::Manager;
    let store = app.state::<SharedStore>();
    let Some(title) = crate::conversations::title_of(&store, project_id, conversation) else {
        return;
    };
    let Some(title) = named(&title) else { return };
    let Some(session) = crate::acp::session_of(app, &format!("{project_id}/{conversation}"))
    else {
        return;
    };
    let Some(path) = titles_file(app) else { return };
    let mut map = titles(app);
    if map.get(&session).map(String::as_str) == Some(title) {
        return;
    }
    map.insert(session, title.to_string());
    if let Ok(body) = serde_json::to_string(&map) {
        let _ = crate::fsx::write_atomic(&path, body);
    }
}

/// **Favoris et groupes : un rangement à soi, posé sur les sessions.**
///
/// Même endroit et même raison que les titres : on n'écrit pas dans les
/// fichiers de Claude Code, et une session ne quitte pas la machine — la ranger
/// dans le dépôt promettrait à un collègue des fils qu'il n'a pas. La clé est
/// l'identifiant de session, unique d'un projet à l'autre : un seul fichier
/// suffit pour tous.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct Mark {
    #[serde(default)]
    star: bool,
    #[serde(default)]
    group: String,
}

fn marks_file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    titles_file(app).map(|p| p.with_file_name("session-marks.json"))
}

fn marks(app: &tauri::AppHandle) -> HashMap<String, Mark> {
    marks_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Lire, modifier, réécrire. Une marque revenue à zéro sort du fichier : il ne
/// garde que ce que l'humain a vraiment posé.
fn mark(app: &tauri::AppHandle, session: &str, f: impl FnOnce(&mut Mark)) -> Result<(), String> {
    let path = marks_file(app).ok_or("configuration introuvable")?;
    let mut map = marks(app);
    let m = map.entry(session.to_string()).or_default();
    f(m);
    if !m.star && m.group.is_empty() {
        map.remove(session);
    }
    let body = serde_json::to_string(&map).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&path, body).map_err(|e| format!("écriture impossible : {e}"))
}

#[tauri::command(async)]
pub fn session_star(app: tauri::AppHandle, session_id: String, star: bool) -> Result<(), String> {
    mark(&app, &session_id, |m| m.star = star)
}

/// `group` vide : la session sort de son groupe. Un groupe n'existe que tant
/// qu'une session le porte — pas de liste à tenir à côté.
#[tauri::command(async)]
pub fn session_group(app: tauri::AppHandle, session_id: String, group: String) -> Result<(), String> {
    mark(&app, &session_id, |m| m.group = group.trim().to_string())
}

/// Un passage trouvé dans un fil.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub id: String,
    /// Le passage, recadré autour de ce qu'on cherchait.
    pub snippet: String,
    /// `user` ou `agent` : qui l'a dit.
    pub who: String,
}

/// Où commence `needle` dans `hay`, en caractères, sans tenir compte de la
/// casse. Comparé caractère par caractère pour que la position trouvée vaille
/// dans le texte d'origine — `to_lowercase` sur la chaîne entière peut en
/// changer la longueur. `needle` arrive déjà en minuscules.
fn find_folded(hay: &[char], needle: &[char]) -> Option<usize> {
    let fold = |c: char| c.to_lowercase().next().unwrap_or(c);
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    (0..=hay.len() - needle.len())
        .find(|&i| needle.iter().enumerate().all(|(j, &n)| fold(hay[i + j]) == n))
}

/// Le contexte gardé de part et d'autre du passage, en caractères.
const AROUND: usize = 60;

/// Le premier passage d'un fil qui contient `needle`, dans ce que l'humain et
/// l'agent se sont dit — pas dans les sorties d'outils ni les réflexions, qui
/// noieraient chaque recherche sous du code.
///
/// **Lu en entier, ligne à ligne**, et c'est le prix d'une vraie recherche. Une
/// ligne n'est décodée que si son texte brut contient déjà le mot : sur un fil
/// de travail de cent méga-octets, presque aucune ne le contient.
fn search_file(path: &std::path::Path, needle: &[char], raw: &str) -> Option<(String, String)> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
        if !line.to_lowercase().contains(raw) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let mut out = Vec::new();
        to_entries(&v, &mut out);
        for e in out {
            let who = e.get("kind").and_then(|k| k.as_str()).unwrap_or("");
            if who != "user" && who != "agent" {
                continue;
            }
            let text: Vec<char> = e
                .get("text")
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .chars()
                .collect();
            let Some(at) = find_folded(&text, needle) else { continue };
            let from = at.saturating_sub(AROUND);
            let to = (at + needle.len() + AROUND).min(text.len());
            let mut snippet: String = text[from..to]
                .iter()
                .map(|&c| if c.is_whitespace() { ' ' } else { c })
                .collect();
            if from > 0 {
                snippet = format!("…{}", snippet.trim_start());
            }
            if to < text.len() {
                snippet = format!("{}…", snippet.trim_end());
            }
            return Some((snippet, who.to_string()));
        }
    }
    None
}

/// **Chercher dans le contenu des fils**, pas seulement dans leurs titres.
///
/// Le titre et le premier message se filtrent sur place, côté interface. Ceci
/// est l'autre moitié : retrouver le fil où l'on avait parlé de quelque chose,
/// quand on ne sait plus lequel c'était. Un passage par fil suffit à le
/// reconnaître.
#[tauri::command]
pub async fn sessions_search(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    query: String,
) -> Result<Vec<Hit>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    let query = query.trim().to_string();
    if query.chars().count() < 2 {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let raw = query.to_lowercase();
        let needle: Vec<char> = query
            .chars()
            .map(|c| c.to_lowercase().next().unwrap_or(c))
            .collect();
        session_files(&root)
            .into_iter()
            .filter_map(|p| {
                let id = p.file_stem()?.to_string_lossy().to_string();
                let (snippet, who) = search_file(&p, &needle, &raw)?;
                Some(Hit { id, snippet, who })
            })
            .collect()
    })
    .await
    .map_err(|e| format!("recherche interrompue : {e}"))
}

/// The sessions held in the project's folder, most recent first.
///
/// **`async` is mandatory.** A synchronous command runs on the main thread:
/// walking multi-megabyte files there freezes the whole interface. That's the
/// fourth place this trap has cost us.
#[tauri::command]
pub async fn sessions_list(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<PastSession>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    let kinds = crate::acp::session_kinds(&app);
    // Les onglets ouverts par-dessus : leur titre est le plus frais, même quand
    // il n'a pas encore été laissé à la session.
    let mut names = titles(&app);
    let mut marks = marks(&app);
    for c in crate::conversations::load_all(&store, &project_id) {
        if let (Some(t), Some(s)) = (
            named(&c.title),
            crate::acp::session_of(&app, &format!("{project_id}/{}", c.id)),
        ) {
            names.insert(s, t.to_string());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut list = scan(&root);
        for s in &mut list {
            s.kind = kinds.get(&s.id).cloned().unwrap_or_default();
            s.dir = relative(&root, std::path::Path::new(&s.dir)).unwrap_or_default();
            if let Some(t) = names.remove(&s.id) {
                s.title = t;
            }
            if let Some(m) = marks.remove(&s.id) {
                s.star = m.star;
                s.group = m.group;
            }
        }
        list
    })
    .await
    .map_err(|e| format!("reading the sessions was interrupted: {e}"))
}

/// Ce que pèse un fil, et quand il a parlé pour la dernière fois.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Weight {
    /// La conversation, pas la session : c'est l'onglet qu'on affiche.
    pub conversation: String,
    /// Le contexte relu au dernier appel. `0` si on n'a rien trouvé.
    pub used: u64,
    /// Le dernier tour, en millisecondes depuis l'époque. `0` si inconnu.
    pub at: i64,
}

/// **Peser les fils sans les ouvrir.**
///
/// Le `localStorage` gardait ces deux nombres et les perdait à chaque fois que
/// ça comptait : le développement et la version installée n'ont pas la même
/// origine, donc pas le même stockage, et une réinstallation repart à blanc.
/// Or on ne les invente pas — Claude Code les écrit, tour après tour, dans le
/// transcript. C'est la source, le reste n'était qu'une copie qui s'évapore.
///
/// **Le contexte relu, c'est la somme des trois entrées.** Anthropic compte
/// séparément ce qui est lu depuis le cache, ce qui vient d'y être écrit et ce
/// qui entre sans cache ; leur total est ce que le modèle a relu à cet appel,
/// c'est-à-dire le poids du fil. Même règle que `usage.rs`.
///
/// On lit par la **fin**, avec la fenêtre de `read_tail` : un fil de travail
/// atteint la centaine de méga-octets, et on n'en veut que le dernier tour.
#[tauri::command]
pub async fn threads_weigh(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Weight>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    let ids = crate::acp::session_ids(&app);
    tauri::async_runtime::spawn_blocking(move || {
        ids.into_iter()
            .filter_map(|(conversation, session)| {
                let path = find_session(&root, &session)?;
                let (used, at) = weigh(&path);
                // Un fichier trouvé mais muet ne vaut pas mieux qu'aucun
                // fichier : mieux vaut que la colonne n'affiche rien que
                // d'afficher zéro, qui se lit comme « ce fil est vide ».
                (used > 0 || at > 0).then_some(Weight {
                    conversation,
                    used,
                    at,
                })
            })
            .collect()
    })
    .await
    .map_err(|e| format!("la pesée des fils a été interrompue : {e}"))
}

/// Le dernier enregistrement qui porte un décompte, dans la fin du fichier.
///
/// On remonte plutôt qu'on ne descend : le dernier appel est le seul qui dise
/// l'état actuel du contexte, et les précédents ne feraient que le contredire.
/// L'horodatage est celui de ce même enregistrement — le fil a parlé à ce
/// moment-là, et c'est de là que court l'heure du cache.
fn weigh(path: &std::path::Path) -> (u64, i64) {
    let mut best: (u64, i64) = (0, 0);
    for line in raw_tail(path, TAIL_WINDOW) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let Some(u) = v.pointer("/message/usage") else {
            continue;
        };
        let n = |k: &str| u.get(k).and_then(serde_json::Value::as_u64).unwrap_or(0);
        let used = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
        if used == 0 {
            continue;
        }
        let at = v
            .get("timestamp")
            .and_then(serde_json::Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp_millis())
            .unwrap_or(0);
        best = (used, at);
    }
    best
}

/// Les lignes brutes de la fin du fichier — sans les traduire en entrées.
///
/// `read_tail` juste en dessous fait le même seek, puis convertit pour
/// l'affichage du transcript. Ici on veut les décomptes, que cette conversion
/// jette. Deux lecteurs pour deux besoins, plutôt qu'un qui rende les deux.
fn raw_tail(path: &std::path::Path, window: u64) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(window);
    if file.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&raw);
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    // Coupée en son milieu dès qu'on n'a pas commencé au début du fichier.
    if from > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

/// Les fichiers de session du projet, sous-dossiers compris.
fn session_files(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let Some(projects) = home().map(|h| h.join(".claude").join("projects")) else {
        return Vec::new();
    };
    let Ok(dirs) = std::fs::read_dir(&projects) else {
        return Vec::new();
    };

    // **Subfolders count.** Claude Code files a session under the folder it was
    // launched from: a project's big work threads often live in `app/` or
    // `game/`, not at its root. Looking only at the root made them invisible —
    // that's what the list was missing.
    let prefix = encode(root);
    dirs.filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            let Some(name) = p.file_name().map(|n| n.to_string_lossy().to_string()) else {
                return false;
            };
            name == prefix || name.starts_with(&format!("{prefix}-"))
        })
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.filter_map(Result::ok).map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect()
}

fn scan(root: &std::path::Path) -> Vec<PastSession> {
    let mut out: Vec<PastSession> = session_files(root)
        .iter()
        .filter_map(|p| describe(p))
        .collect();

    out.sort_by(|a, b| b.started.cmp(&a.started));
    out
}

/// The window read from the end of the file.
///
/// That's the whole point: a work thread runs to ninety megabytes, and we only
/// want its end. We seek to `size - WINDOW` and read from there — so the cost
/// no longer depends on the thread's size.
const TAIL_WINDOW: u64 = 1_000_000;

/// If the window gave nothing — a single huge message can fill it — we retry
/// once, wider, and stop there.
const TAIL_RETRY: u64 = 8_000_000;

fn find_session(root: &std::path::Path, id: &str) -> Option<std::path::PathBuf> {
    let projects = home()?.join(".claude").join("projects");
    let prefix = encode(root);
    std::fs::read_dir(&projects)
        .ok()?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .is_some_and(|n| n == prefix || n.starts_with(&format!("{prefix}-")))
        })
        .map(|d| d.join(format!("{id}.jsonl")))
        .find(|p| p.is_file())
}

/// La session a-t-elle été écrite ? Une session ouverte sans qu'on lui ait
/// rien dit n'a pas de fichier : c'est la seule qu'on peut remplacer sans rien
/// perdre.
pub fn session_exists(root: &std::path::Path, id: &str) -> bool {
    find_session(root, id).is_some()
}

/// Le dernier tour de cette session s'est-il arrêté en plein milieu ?
///
/// Vu le 4 décembre : l'application tombe pendant qu'un agent travaille, et
/// au redémarrage le fil a l'air au repos, comme si le travail était fini.
/// Le fichier, lui, le sait : il finit sur un appel d'outil sans résultat, ou
/// sur un message auquel personne n'a répondu.
pub fn ended_mid_turn(root: &std::path::Path, id: &str) -> bool {
    let Some(path) = find_session(root, id) else {
        return false;
    };
    let mut lines = raw_tail(&path, TAIL_WINDOW);
    if lines.is_empty() {
        lines = raw_tail(&path, TAIL_RETRY);
    }
    mid_turn(&lines)
}

/// Le jugement de `ended_mid_turn`, sur les lignes brutes.
///
/// On remonte jusqu'à la dernière parole — de l'agent ou vers lui. Le reste
/// (titres, files d'attente, pièces jointes, compactage) ne dit rien du tour.
/// - l'agent a parlé en dernier : fini s'il n'a appelé aucun outil ;
/// - un message vers lui en dernier : interrompu, sauf si c'est l'humain qui a
///   arrêté le tour lui-même.
fn mid_turn(lines: &[String]) -> bool {
    for line in lines.iter().rev() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if v.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true)
            || v.get("isMeta").and_then(serde_json::Value::as_bool) == Some(true)
        {
            continue;
        }
        let content = v.pointer("/message/content");
        match v.get("type").and_then(serde_json::Value::as_str) {
            Some("assistant") => {
                return content
                    .and_then(serde_json::Value::as_array)
                    .is_some_and(|parts| {
                        parts.iter().any(|p| p.get("type").and_then(|t| t.as_str()) == Some("tool_use"))
                    });
            }
            Some("user") => {
                let text = match content {
                    Some(serde_json::Value::String(s)) => s.clone(),
                    Some(serde_json::Value::Array(parts)) => parts
                        .iter()
                        .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                        .collect::<Vec<_>>()
                        .join(" "),
                    _ => String::new(),
                };
                return !text.contains("[Request interrupted by user");
            }
            _ => continue,
        }
    }
    false
}

/// Ce que l'humain a tapé, sans le contexte que better-vibes place devant.
///
/// Le contenu est tantôt un texte, tantôt une liste de morceaux. Depuis qu'on
/// envoie le contexte à part, c'est un morceau qu'on écarte ; avant, il était
/// collé devant le message, et on le coupe au dernier séparateur — le contexte
/// en contient un lui-même, c'est le dernier qui ouvre la parole de l'humain.
fn spoken(content: Option<&serde_json::Value>) -> String {
    let is_context = |s: &str| s.trim_start().starts_with(crate::situation::OPENING);
    let text = match content {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
            .filter(|t| !is_context(t))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    if !is_context(&text) {
        return text;
    }
    const SEP: &str = "\n---\n\n";
    text.rfind(SEP)
        .map(|i| text[i + SEP.len()..].to_string())
        .unwrap_or_default()
}

/// Turns a log line into a transcript entry, in our format.
fn to_entries(v: &serde_json::Value, out: &mut Vec<serde_json::Value>) {
    use serde_json::json;

    match v.get("type").and_then(|t| t.as_str()) {
        Some("user") => {
            let text = spoken(v.pointer("/message/content"));
            let text = text.trim();
            // What the tooling injects wasn't said by the human.
            if !text.is_empty() && !text.starts_with('<') {
                out.push(json!({ "kind": "user", "text": text }));
            }
        }
        Some("assistant") => {
            let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else {
                return;
            };
            for b in blocks {
                match b.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                            if !t.trim().is_empty() {
                                out.push(json!({ "kind": "agent", "text": t }));
                            }
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = b.get("thinking").and_then(|t| t.as_str()) {
                            if !t.trim().is_empty() {
                                out.push(json!({ "kind": "thought", "text": t }));
                            }
                        }
                    }
                    Some("tool_use") => {
                        let name = b.get("name").and_then(|t| t.as_str()).unwrap_or("outil");
                        let id = b.get("id").and_then(|t| t.as_str()).unwrap_or("");
                        out.push(json!({
                            "kind": "tool", "id": id, "title": name, "status": "completed"
                        }));
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn read_tail(path: &std::path::Path, window: u64, limit: usize) -> Vec<serde_json::Value> {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(window);
    if file.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }

    let mut buf = String::new();
    // A window cuts in the middle of a character: we read bytes and ignore what
    // isn't valid UTF-8 rather than fail.
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return Vec::new();
    }
    buf.push_str(&String::from_utf8_lossy(&raw));

    let mut lines: Vec<&str> = buf.lines().collect();
    // The first line is truncated as soon as we didn't start at the beginning.
    if from > 0 && !lines.is_empty() {
        lines.remove(0);
    }

    let mut out = Vec::new();
    for line in lines {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            to_entries(&v, &mut out);
        }
    }
    if out.len() > limit {
        out.drain(..out.len() - limit);
    }
    out
}

/// The end of a resumed conversation, to show it on screen.
///
/// `session/load` gives the agent its memory back but replays nothing: without
/// this, you resume a thread and the screen stays empty while it remembers
/// everything.
#[tauri::command]
pub async fn session_tail(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    session_id: String,
    limit: usize,
) -> Result<Vec<serde_json::Value>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = find_session(&root, &session_id) else {
            return Vec::new();
        };
        let first = read_tail(&path, TAIL_WINDOW, limit);
        if first.is_empty() {
            read_tail(&path, TAIL_RETRY, limit)
        } else {
            first
        }
    })
    .await
    .map_err(|e| format!("lecture du fil interrompue : {e}"))
}

/// Deletes a session from disk.
///
/// It's the only write we allow ourselves in Claude Code's storage, and it is
/// always **explicitly asked for** — never a side effect of something else. The
/// side folder goes with it: leaving it behind would make an orphan nothing
/// attaches to any more.
#[tauri::command]
pub async fn session_delete(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    session_id: String,
) -> Result<(), String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Err(format!("unknown project: {project_id}"));
    };
    // A session id is a UUID: nothing else may pass.
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("identifier refused".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = find_session(&root, &session_id) else {
            return Err("session introuvable".to_string());
        };
        std::fs::remove_file(&path).map_err(|e| format!("suppression impossible : {e}"))?;
        // `<id>/` holds tool results and subagents.
        let _ = std::fs::remove_dir_all(path.with_extension(""));
        Ok(())
    })
    .await
    .map_err(|e| format!("deletion was interrupted: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::{find_folded, mid_turn, relative};

    fn lines(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn un_tour_coupe_sur_un_outil_se_voit() {
        // La fin réelle de la session coupée le 4 décembre, à l'essentiel.
        let l = lines(&[
            r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Enquête sur un blocage"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Je suis le tour 2."}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"PowerShell"}]}}"#,
        ]);
        assert!(mid_turn(&l));
    }

    #[test]
    fn un_message_sans_reponse_est_un_tour_coupe() {
        let l = lines(&[
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Fini."}]}}"#,
            r#"{"type":"user","message":{"content":"Et maintenant ?"}}"#,
            r#"{"type":"queue-operation","operation":"dequeue"}"#,
        ]);
        assert!(mid_turn(&l));
        let resultat = lines(&[
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}"#,
        ]);
        assert!(mid_turn(&resultat));
    }

    #[test]
    fn un_tour_fini_ou_arrete_par_l_humain_n_est_pas_coupe() {
        let fini = lines(&[
            r#"{"type":"user","message":{"content":"Salut"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Bonjour."}]}}"#,
            r#"{"type":"system","subtype":"turn_duration"}"#,
        ]);
        assert!(!mid_turn(&fini));
        let arrete = lines(&[
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#,
        ]);
        assert!(!mid_turn(&arrete));
        assert!(!mid_turn(&[]));
    }

    #[test]
    fn cherche_sans_la_casse() {
        let hay: Vec<char> = "Le Déploiement Vercel".chars().collect();
        let needle: Vec<char> = "déploiement".chars().collect();
        assert_eq!(find_folded(&hay, &needle), Some(3));
        let absent: Vec<char> = "absent".chars().collect();
        assert_eq!(find_folded(&hay, &absent), None);
    }
    use std::path::Path;

    #[test]
    fn relatif_a_la_racine() {
        let root = Path::new(r"C:\workspace\projets\aincubator");
        assert_eq!(relative(root, root).as_deref(), Some(""));
        assert_eq!(
            relative(root, Path::new(r"C:\workspace\projets\aincubator\research\notes")).as_deref(),
            Some("research/notes")
        );
        // Un voisin qui commence pareil n'est pas un sous-dossier.
        assert_eq!(relative(root, Path::new(r"C:\workspace\projets\aincubator2")), None);
        assert_eq!(relative(root, Path::new(r"C:\workspace")), None);
    }

    #[cfg(windows)]
    #[test]
    fn la_casse_ne_compte_pas_sous_windows() {
        let root = Path::new(r"C:\Workspace\Projets\aincubator");
        assert_eq!(
            relative(root, Path::new(r"c:\workspace\projets\aincubator\research")).as_deref(),
            Some("research")
        );
    }
}
