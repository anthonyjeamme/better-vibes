//! Retrouver les conversations déjà tenues dans ce dossier, chez les deux
//! fournisseurs.
//!
//! La lecture des fichiers vit dans la brique (`agents::history`) : elle sait
//! où Claude Code et Codex rangent leurs sessions, et comment les relire. Ici
//! on n'ajoute que ce qui appartient à l'atelier — le titre de l'onglet, les
//! favoris et groupes, ce que chaque session servait (`kind`) —, et les
//! commandes.
//!
//! **On lit leurs fichiers, on n'y écrit jamais** (sauf la suppression qu'un
//! humain demande). Toute lecture qui échoue rend une liste vide.

use std::collections::HashMap;

use agents::history::{self, Context, Homes};
use serde::Serialize;

use crate::held::held;
use crate::projects::SharedStore;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastSession {
    /// The session id, which is also the file name.
    pub id: String,
    /// `claude` ou `codex` : chez qui la session vit, donc chez qui la rouvrir.
    pub provider: String,
    /// Last activity, taken from the file — so it's free.
    pub started: String,
    /// The tab's name when the session was ours, the provider's otherwise.
    pub title: String,
    /// The start of the first human message — enough to recognise it.
    pub preview: String,
    /// The thread's size, in bytes.
    pub size: u64,
    /// `"cli"` for the terminal, `"sdk"` for what the workshop launched.
    pub origin: String,
    /// What the thread was for, **from our point of view**: `"conversation"` or
    /// `"work"`. Empty when the thread doesn't come from us.
    pub kind: String,
    /// Le dossier d'où la session a été lancée, **relatif à la racine** et en
    /// `/`. Vide pour la racine elle-même.
    pub dir: String,
    /// Mise en favori par l'humain. Voir `marks`.
    pub star: bool,
    /// Le groupe où l'humain l'a rangée, vide sinon. Voir `marks`.
    pub group: String,
}

/// Ce que l'atelier glisse devant chaque message, à écarter à la relecture.
fn ctx() -> Context<'static> {
    Context { opening: crate::situation::OPENING }
}

fn homes() -> Homes {
    Homes::detect()
}

/// Le chemin de `cwd` relatif à `root`, en `/` — `None` s'il en sort.
pub fn relative(root: &std::path::Path, cwd: &std::path::Path) -> Option<String> {
    history::relative(root, cwd)
}

/// Le dossier d'où une session a été lancée, lu dans son propre fichier chez
/// son fournisseur : c'est le fichier qui fait foi, pas nous.
pub fn session_cwd_for(provider: &str, root: &std::path::Path, id: &str) -> Option<std::path::PathBuf> {
    history::cwd(&homes(), provider, root, id)
}

/// La session **Claude** a-t-elle été écrite ? Voir `session_exists_for`.
pub fn session_exists(root: &std::path::Path, id: &str) -> bool {
    session_exists_for(history::CLAUDE, root, id)
}

/// La session a-t-elle été écrite ? Une session ouverte sans qu'on lui ait
/// rien dit n'a pas de fichier : c'est la seule qu'on peut remplacer sans rien
/// perdre.
pub fn session_exists_for(provider: &str, root: &std::path::Path, id: &str) -> bool {
    history::exists(&homes(), provider, root, id)
}

/// Le dernier tour d'une session **Claude** s'est-il arrêté en plein milieu ?
pub fn ended_mid_turn(root: &std::path::Path, id: &str) -> bool {
    ended_mid_turn_for(history::CLAUDE, root, id)
}

/// Le dernier tour s'est-il arrêté en plein milieu ? L'application tombe
/// pendant qu'un agent travaille, et au redémarrage le fil a l'air au repos :
/// le fichier, lui, le sait.
pub fn ended_mid_turn_for(provider: &str, root: &std::path::Path, id: &str) -> bool {
    history::ended_mid_turn(&homes(), provider, root, id)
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
    let Some(session) = crate::agent::session_of(app, &format!("{project_id}/{conversation}"))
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
pub type Hit = history::Hit;

/// **Chercher dans le contenu des fils**, des deux fournisseurs, pas seulement
/// dans leurs titres.
#[tauri::command]
pub async fn sessions_search(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    query: String,
) -> Result<Vec<Hit>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || history::search(&homes(), &root, &query, ctx()))
        .await
        .map_err(|e| format!("recherche interrompue : {e}"))
}

/// The sessions held in the project's folder, both providers, most recent
/// first.
///
/// **`async` is mandatory.** Walking multi-megabyte files on the main thread
/// freezes the whole interface.
#[tauri::command]
pub async fn sessions_list(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<PastSession>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    let kinds = crate::agent::session_kinds(&app);
    // Les onglets ouverts par-dessus : leur titre est le plus frais, même quand
    // il n'a pas encore été laissé à la session.
    let mut names = titles(&app);
    let mut marks = marks(&app);
    for c in crate::conversations::load_all(&store, &project_id) {
        if let (Some(t), Some(s)) = (
            named(&c.title),
            crate::agent::session_of(&app, &format!("{project_id}/{}", c.id)),
        ) {
            names.insert(s, t.to_string());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        history::list(&homes(), &root, ctx())
            .into_iter()
            .map(|p| {
                let mark = marks.remove(&p.id).unwrap_or_default();
                PastSession {
                    kind: kinds.get(&p.id).cloned().unwrap_or_default(),
                    dir: relative(&root, std::path::Path::new(&p.cwd)).unwrap_or_default(),
                    title: names.remove(&p.id).unwrap_or(p.title),
                    star: mark.star,
                    group: mark.group,
                    id: p.id,
                    provider: p.provider,
                    started: p.started,
                    preview: p.preview,
                    size: p.size,
                    origin: p.origin,
                }
            })
            .collect()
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
    /// Chez qui vit la session : `claude` ou `codex`.
    pub provider: String,
}

/// **Peser les fils sans les ouvrir**, dans le fichier de chaque session —
/// chez Claude comme chez Codex, on lit le dernier décompte écrit.
#[tauri::command]
pub async fn threads_weigh(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Weight>, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    let ids = crate::agent::session_ids(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let homes = homes();
        ids.into_iter()
            .filter_map(|(conversation, session)| {
                let (provider, _) = history::locate(&homes, &root, &session)?;
                let (used, at) = history::weigh(&homes, &root, &session);
                // Un fichier muet ne vaut pas mieux qu'aucun : zéro se lirait
                // « ce fil est vide ».
                (used > 0 || at > 0).then(|| Weight {
                    conversation,
                    used,
                    at,
                    provider: provider.to_string(),
                })
            })
            .collect()
    })
    .await
    .map_err(|e| format!("la pesée des fils a été interrompue : {e}"))
}

/// The end of a resumed conversation, to show it on screen — whichever
/// provider holds it.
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
        history::tail(&homes(), &root, &session_id, limit, ctx())
    })
    .await
    .map_err(|e| format!("lecture du fil interrompue : {e}"))
}

/// Deletes a session from disk — always **explicitly asked for**.
#[tauri::command]
pub async fn session_delete(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    session_id: String,
) -> Result<(), String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Err(format!("unknown project: {project_id}"));
    };
    tauri::async_runtime::spawn_blocking(move || history::delete(&homes(), &root, &session_id))
        .await
        .map_err(|e| format!("deletion was interrupted: {e}"))?
}
