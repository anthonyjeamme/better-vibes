//! A project's conversations.
//!
//! `.better-vibes/conversations.json`, in the repo (§6). We only keep the
//! **name**: the content lives in the transcript, the memory in the agent, and
//! the session in the config. A conversation holds nothing exclusively (§2),
//! so its record fits in two fields.
//!
//! This list is what replaces `claude --resume`: you reopen the project, the
//! columns are there, and each finds its session on its own.

use serde::{Deserialize, Serialize};

use crate::jsonfile;
use crate::projects::SharedStore;

const FILE: &str = "conversations.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    pub title: String,
    /// The frame it belongs to.
    ///
    /// Several conversations sharing the same `pane` are tabs of the same
    /// frame. Empty = a frame of its own — that's the original case, so
    /// existing files stay readable without migration.
    #[serde(default)]
    pub pane: String,
    /// A fresh tab: it's waiting for someone to choose which session to open.
    ///
    /// The flag lives in the file and not on screen: closing the application
    /// before choosing must not turn the choice into a fresh session decided
    /// for you.
    #[serde(default)]
    pub pending: bool,
    /// A visual marker chosen by the human. Empty = neutral.
    ///
    /// It means nothing to the machine, and that's the point: it's **their** way
    /// of finding a thread by eye, not a category imposed on them.
    #[serde(default)]
    pub color: String,
    /// What this tab **is**. Empty = an agent thread, the original case;
    /// `notes` = the project's scratch pad.
    ///
    /// A tab only ever had one possible nature, so it didn't have to say it.
    /// Notes now open like a conversation — same frame, same reordering, same
    /// split — so on reload we must know which one starts an agent and which
    /// one doesn't.
    #[serde(default)]
    pub kind: String,
    /// Le fichier du dépôt qu'un onglet `doc` montre, relatif à la racine.
    ///
    /// Vide pour tous les autres. Le chemin **est** l'identité du document : il
    /// n'y a pas de registre, pas d'identifiant à nous, rien à tenir à jour —
    /// le dépôt tient déjà la liste de ce qui existe. Rouvrir le projet rouvre
    /// donc le fichier tel qu'il est sur le disque à cet instant, et non tel
    /// qu'on l'avait vu.
    ///
    /// En `/` toujours, y compris écrit depuis Windows : la liste des onglets
    /// part avec le projet.
    #[serde(default)]
    pub doc: String,
    /// The conversation this one was **split off from**, when it was.
    ///
    /// A fork is a conversation like the others — it holds nothing exclusively,
    /// it is closed and reopened the same way. The link is not ownership: it is
    /// the only thing that lets the parent thread say *this is running beside
    /// me*, and it is what a fork is for.
    ///
    /// Empty for anything opened by hand, which is nearly everything.
    #[serde(default)]
    pub parent: String,
    /// **Ne compacte jamais ce fil-là**, quoi que disent les réglages.
    ///
    /// Le compactage automatique répare une dépense qu'on ne voyait pas, mais
    /// il a un prix : un résumé oublie. Sur une conversation de conception —
    /// celle où l'on pèse une décision pendant une heure, où l'on revient sur
    /// ce qu'on a dit trois questions plus tôt — l'oubli coûte plus cher que
    /// les jetons.
    ///
    /// L'interrupteur est ici, dans le dépôt, et non dans le stockage local :
    /// il décrit la conversation, pas la machine qui la regarde. Un fil qu'on
    /// protège doit le rester en rouvrant le projet ailleurs.
    #[serde(default)]
    pub keep: bool,
}

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    jsonfile::path_in(store, project_id, FILE)
}

fn load(store: &SharedStore, project_id: &str) -> Vec<Conversation> {
    path(store, project_id)
        .map(|p| jsonfile::read(&p))
        .unwrap_or_default()
}

/// Lire, modifier, réécrire — sous le verrou du fichier. Voir `jsonfile`.
///
/// Ce fichier est écrit depuis deux côtés : les commandes de l'interface, et
/// le serveur MCP quand l'agent demande un fork. Sans le verrou, le fork
/// pouvait disparaître sous un renommage parti au même instant.
fn update(
    store: &SharedStore,
    project_id: &str,
    f: impl FnOnce(&mut Vec<Conversation>) -> bool,
) -> Result<Vec<Conversation>, String> {
    jsonfile::update(&path(store, project_id)?, f)
}

/// Les onglets du projet, pour qui doit les lire hors d'une commande.
pub fn load_all(store: &SharedStore, project_id: &str) -> Vec<Conversation> {
    load(store, project_id)
}

/// Le titre d'un onglet, tel qu'il est écrit.
pub fn title_of(store: &SharedStore, project_id: &str, id: &str) -> Option<String> {
    load(store, project_id)
        .into_iter()
        .find(|c| c.id == id)
        .map(|c| c.title)
}

#[tauri::command(async)]
pub fn conversations_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Vec<Conversation> {
    load(&store, &project_id)
}

/// `after`: insert right after this column. Splitting must put the new one
/// beside the one being split, not at the end of the row.
#[tauri::command(async)]
pub fn conversation_create(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    title: String,
    after: Option<String>,
    pane: Option<String>,
    pending: Option<bool>,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        if list.iter().any(|c| c.id == id) {
            return false;
        }
        let fresh = Conversation {
            id: id.clone(),
            title: title.trim().to_string(),
            pane: pane.unwrap_or_else(|| id.clone()),
            pending: pending.unwrap_or(false),
            color: String::new(),
            // Undetermined until the human has chosen: a fresh tab is waiting,
            // and it's the choice that gives it its nature.
            kind: String::new(),
            doc: String::new(),
            parent: String::new(),
            keep: false,
        };
        match after.and_then(|a| list.iter().position(|c| c.id == a)) {
            Some(n) => list.insert(n + 1, fresh),
            None => list.push(fresh),
        }
        true
    })
}

/// Moves a conversation to position `to` **among the tabs of its frame**. The
/// file's order is authoritative, here as everywhere.
#[tauri::command(async)]
pub fn conversation_move(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    to: usize,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(from) = list.iter().position(|c| c.id == id) else {
            return false;
        };
        let pane = if list[from].pane.is_empty() {
            list[from].id.clone()
        } else {
            list[from].pane.clone()
        };

        // The global positions of this frame's tabs, in order.
        let slots: Vec<usize> = list
            .iter()
            .enumerate()
            .filter(|(_, c)| {
                let p = if c.pane.is_empty() { &c.id } else { &c.pane };
                *p == pane
            })
            .map(|(i, _)| i)
            .collect();

        let Some(&target) = slots.get(to.min(slots.len().saturating_sub(1))) else {
            return false;
        };
        if target == from {
            return false;
        }

        let moved = list.remove(from);
        // Removing shifts what follows by one, and the target slot was read
        // before the removal: inserting at that same index lands the tab
        // right where the one it displaces used to be.
        list.insert(target.min(list.len()), moved);
        true
    })
}

/// Move a tab **to another frame**, at a given rank.
///
/// Reordering within a frame already existed; this is the other half — and it
/// could not be expressed with it, since `conversation_move` reasons inside one
/// `pane` and never changes it.
///
/// **The frame is designated by one of its tabs**, not by its identifier.
/// A pane's name is the id of whichever conversation founded it, which is a
/// detail of how frames are stored; the caller has a tab under the cursor, and
/// that is what it knows. Asking it to translate would be leaking our storage
/// into the interface.
///
/// The rank is a position **among the target's tabs**, and it is clamped rather
/// than refused: a drop past the last tab means “at the end”, which is exactly
/// what someone doing it expects.
#[tauri::command(async)]
pub fn conversation_regroup(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    // `beside` : un onglet du cadre visé. Vide, c'est un cadre à soi.
    beside: String,
    to: usize,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(from) = list.iter().position(|c| c.id == id) else {
            return false;
        };
        // A frame is named after the tab that founded it; an empty `pane`
        // means the conversation is its own frame.
        let pane_of = |c: &Conversation| {
            if c.pane.is_empty() { c.id.clone() } else { c.pane.clone() }
        };
        let target = if beside.is_empty() {
            list[from].id.clone()
        } else {
            match list.iter().find(|c| c.id == beside) {
                Some(c) => pane_of(c),
                None => return false,
            }
        };

        let mut moved = list.remove(from);
        moved.pane = target.clone();

        // Where the target frame's tabs sit in the flat list, once ours is out.
        let slots: Vec<usize> = list
            .iter()
            .enumerate()
            .filter(|(_, c)| pane_of(c) == target)
            .map(|(i, _)| i)
            .collect();

        let at = match slots.get(to) {
            Some(&i) => i,
            // Past the last one, or an empty frame: at the end of that frame,
            // and failing that at the end of the list.
            None => slots.last().map(|&i| i + 1).unwrap_or(list.len()),
        };
        list.insert(at.min(list.len()), moved);
        true
    })
}

/// Détacher un onglet dans un cadre à lui, **à une place choisie**.
///
/// `conversation_regroup` sait déjà faire un cadre à soi — c'est son `beside`
/// vide — mais il le pose toujours en dernier. L'ordre des cadres est l'ordre
/// d'apparition dans la liste, donc « un cadre à soi » y a toujours voulu dire
/// « tout à droite ». Lâcher un onglet **entre** deux cadres demande de dire
/// lequel doit se retrouver à sa droite, et c'est tout ce que celui-ci ajoute.
///
/// `before` : le premier onglet du cadre qui doit rester à droite. Vide = à la
/// fin, c'est-à-dire ce que `regroup` faisait déjà.
///
/// **Le fondateur qui s'en va, et ceux qui restent.** Un cadre porte le nom de
/// l'onglet qui l'a fondé. Quand c'est lui qu'on détache, il reprend ce nom —
/// et ceux qui restent le portent encore : les deux se regrouperaient aussitôt,
/// et la colonne qu'on vient d'ouvrir serait avalée par celle qu'on quitte. On
/// renomme donc le cadre d'origine d'après le premier onglet qui y reste. Le
/// cas ne se pose pas pour `regroup`, où le détaché part sous un autre nom.
#[tauri::command(async)]
pub fn conversation_detach(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    before: String,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(from) = list.iter().position(|c| c.id == id) else {
            return false;
        };
        let pane_of = |c: &Conversation| {
            if c.pane.is_empty() { c.id.clone() } else { c.pane.clone() }
        };

        let key = pane_of(&list[from]);
        let mut moved = list.remove(from);

        if key == moved.id {
            let heir = list
                .iter()
                .find(|c| pane_of(c) == key)
                .map(|c| c.id.clone());
            if let Some(heir) = heir {
                for c in list.iter_mut().filter(|c| pane_of(c) == key) {
                    c.pane = heir.clone();
                }
            }
        }

        moved.pane = moved.id.clone();

        let at = if before.is_empty() {
            list.len()
        } else {
            list.iter()
                .position(|c| c.id == before)
                .unwrap_or(list.len())
        };
        list.insert(at.min(list.len()), moved);
        true
    })
}

/// The choice is made: this tab is no longer waiting for anything.
#[tauri::command(async)]
pub fn conversation_ready(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    kind: Option<String>,
    doc: Option<String>,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(c) = list.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        c.pending = false;
        // The nature is fixed at the moment of choosing, and only once: that
        // choice is what decides whether an agent starts.
        if let Some(k) = kind {
            c.kind = k;
        }
        // Le fichier arrive avec la nature et par le même chemin : un onglet
        // `doc` sans document serait un cadre vide qu'aucun écran ne saurait
        // remplir, et les deux se décident au même instant.
        if let Some(d) = doc {
            c.doc = d;
        }
        true
    })
}

#[tauri::command(async)]
pub fn conversation_color(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    color: String,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(c) = list.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        c.color = color.trim().to_string();
        true
    })
}

/// Protéger un fil du compactage automatique, ou lever la protection.
#[tauri::command(async)]
pub fn conversation_keep(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    keep: bool,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(c) = list.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        c.keep = keep;
        true
    })
}

#[tauri::command(async)]
pub fn conversation_rename(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    title: String,
) -> Result<Vec<Conversation>, String> {
    let list = update(&store, &project_id, |list| {
        let Some(c) = list.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        c.title = title.trim().to_string();
        true
    })?;
    crate::sessions::stamp(&app, &project_id, &id);
    Ok(list)
}

/// Removes the column. The agent itself is stopped by the caller — the process
/// is only a cache, but there's no point leaving it running for nothing.
#[tauri::command(async)]
pub fn conversation_delete(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<Vec<Conversation>, String> {
    // Le titre part avec l'onglet : on le laisse à la session avant, sinon la
    // liste des fils à reprendre retomberait sur le nom que Claude Code lui a
    // donné.
    crate::sessions::stamp(&app, &project_id, &id);
    update(&store, &project_id, |list| {
        let before = list.len();
        list.retain(|c| c.id != id);
        list.len() != before
    })
}

/// The clock alone isn't enough: two forks asked for in the same millisecond
/// would carry the same name. The counter removes the doubt, as it does on the
/// interface side.
fn fresh_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    format!("f{ms:x}{:x}", SEQ.fetch_add(1, Ordering::SeqCst))
}

/// Opens a conversation **beside** another one, and remembers where it came
/// from.
///
/// A tab of the same frame, not a frame of its own: a fork must not take a
/// third of the screen from work that is still the main thread. You reach it in
/// one click, and until you do it costs nothing but a tab.
///
/// It is written to the file before anything starts. A fork whose agent dies at
/// boot must stay reachable — otherwise the work would have been ordered and
/// there would be nowhere left to read what became of it.
pub fn spawn_fork(
    store: &SharedStore,
    project_id: &str,
    parent: &str,
    title: &str,
) -> Result<Conversation, String> {
    let mut made: Option<Conversation> = None;
    update(store, project_id, |list| {
        let Some(at) = list.iter().position(|c| c.id == parent) else {
            return false;
        };
        let pane = if list[at].pane.is_empty() {
            list[at].id.clone()
        } else {
            list[at].pane.clone()
        };

        let fresh = Conversation {
            id: fresh_id(),
            title: title.trim().to_string(),
            pane,
            // Nothing to choose: the fork's nature is settled by the fact of
            // being one. The picker would be asking a question already
            // answered.
            pending: false,
            color: String::new(),
            kind: String::new(),
            doc: String::new(),
            parent: parent.to_string(),
            keep: false,
        };
        list.insert(at + 1, fresh.clone());
        made = Some(fresh);
        true
    })?;
    made.ok_or_else(|| format!("unknown conversation: {parent}"))
}

/// Was this conversation split off from another?
///
/// Read from the file rather than kept in memory: a fork survives a restart,
/// and so must the rule that a fork does not fork.
pub fn parent_of(store: &SharedStore, project_id: &str, id: &str) -> String {
    load(store, project_id)
        .into_iter()
        .find(|c| c.id == id)
        .map(|c| c.parent)
        .unwrap_or_default()
}

const TITLE_PROMPT: &str = r#"Voici le premier message d'un développeur dans une conversation avec un agent de code.

Donne un titre court qui nomme le sujet, dans la langue du message, quatre mots maximum. Aucun guillemet, aucune ponctuation finale, rien d'autre que le titre.

Le message :
"#;

/// Suggests a title from the first message.
///
/// A column called “Untitled” is useless when there are three: the name is what
/// lets you find your thread by eye. We **suggest** it rather than impose it —
/// `/rename` stays in charge.
#[tauri::command]
pub async fn conversation_suggest_title(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    text: String,
) -> Result<String, String> {
    let cwd = crate::projects::root_of(&store, &project_id)?
        .to_string_lossy()
        .to_string();
    let prompt = format!("{TITLE_PROMPT}{}", text.chars().take(1200).collect::<String>());

    let handle = app.clone();
    let said = tauri::async_runtime::spawn_blocking(move || {
        crate::agent::oneshot(
            &handle,
            &cwd,
            "title",
            &prompt,
            Some("haiku"),
            std::time::Duration::from_secs(45),
        )
    })
    .await
    .map_err(|e| format!("titre interrompu : {e}"))??;

    let title = said
        .trim()
        .trim_matches('"')
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();

    if title.is_empty() || title.chars().count() > 60 {
        return Err("titre inexploitable".into());
    }
    Ok(title)
}


// ─── Les archives ───────────────────────────────────────────────────────────
//
// **Archiver, c'est ranger sans rien perdre.** La conversation quitte les
// onglets — et donc la liste qu'on parcourt chaque jour — mais tout reste :
// sa ligne ici, dans `archived.json` à côté, sa session, son déroulé
// (`purge.rs` le garde comme celui d'un onglet ouvert). La désarchiver la
// remet en onglet, dans un cadre à elle, et elle reprend où elle était.
//
// Un fichier à part plutôt qu'un drapeau dans `conversations.json` : tout ce
// qui lit les onglets — l'écran, le compactage, la publication — continue de
// lire des onglets, sans avoir à apprendre à sauter les archives.

const ARCHIVE: &str = "archived.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Archived {
    #[serde(flatten)]
    pub conversation: Conversation,
    /// Quand, en RFC 3339.
    pub archived_at: String,
}

fn archive_path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    jsonfile::path_in(store, project_id, ARCHIVE)
}

pub fn archived_all(store: &SharedStore, project_id: &str) -> Vec<Archived> {
    archive_path(store, project_id)
        .map(|p| jsonfile::read(&p))
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn conversations_archived(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Archived> {
    archived_all(&store, &project_id)
}

/// Range un onglet. L'agent est arrêté par l'appelant, comme à la fermeture ;
/// c'est lui aussi qui refuse un fil qui travaille ou attend une réponse.
#[tauri::command(async)]
pub fn conversation_archive(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<(), String> {
    crate::sessions::stamp(&app, &project_id, &id);
    let mut taken = None;
    update(&store, &project_id, |list| {
        let Some(i) = list.iter().position(|c| c.id == id) else { return false };
        taken = Some(list.remove(i));
        true
    })?;
    let Some(mut conversation) = taken else {
        // Déjà rangée : rien à faire, ce n'est pas une erreur.
        return if archived_all(&store, &project_id).iter().any(|a| a.conversation.id == id) {
            Ok(())
        } else {
            Err("conversation inconnue".into())
        };
    };
    // Un cadre à elle au retour : celui d'où elle vient a pu disparaître.
    conversation.pane = String::new();
    conversation.pending = false;
    let at = chrono::Utc::now().to_rfc3339();
    jsonfile::update(&archive_path(&store, &project_id)?, |list: &mut Vec<Archived>| {
        list.retain(|a| a.conversation.id != id);
        list.push(Archived { conversation, archived_at: at });
        true
    })?;
    Ok(())
}

/// La remet en onglet, à la fin.
#[tauri::command(async)]
pub fn conversation_unarchive(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<(), String> {
    let mut taken = None;
    jsonfile::update(&archive_path(&store, &project_id)?, |list: &mut Vec<Archived>| {
        let Some(i) = list.iter().position(|a| a.conversation.id == id) else { return false };
        taken = Some(list.remove(i).conversation);
        true
    })?;
    let Some(conversation) = taken else {
        return if load(&store, &project_id).iter().any(|c| c.id == id) {
            Ok(())
        } else {
            Err("conversation inconnue".into())
        };
    };
    update(&store, &project_id, |list| {
        if list.iter().any(|c| c.id == conversation.id) {
            return false;
        }
        list.push(conversation);
        true
    })?;
    Ok(())
}

/// Un fil trouvé par la recherche.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub id: String,
    pub title: String,
    pub archived: bool,
    /// Un extrait autour du premier mot trouvé dans le déroulé ; vide si
    /// seul le titre correspond.
    pub snippet: String,
    /// Dernière écriture du déroulé, ms depuis l'époque : le plus récent
    /// d'abord.
    pub at: u64,
}

/// Les mots d'une recherche, sans accents ni majuscules.
fn words(q: &str) -> Vec<String> {
    fold(q).split_whitespace().filter(|w| w.chars().count() >= 2).map(String::from).collect()
}

fn fold(s: &str) -> String {
    s.chars()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            'à' | 'â' | 'ä' | 'á' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'î' | 'ï' | 'í' => 'i',
            'ô' | 'ö' | 'ó' => 'o',
            'ù' | 'û' | 'ü' | 'ú' => 'u',
            'ç' => 'c',
            c => c,
        })
        .collect()
}

/// Le texte lisible d'un déroulé : les chaînes de son JSON, mises bout à bout.
/// On ne suppose rien de sa forme — elle change avec les fournisseurs.
fn text_of(v: &serde_json::Value, out: &mut String) {
    match v {
        serde_json::Value::String(s) => {
            out.push_str(s);
            out.push(' ');
        }
        serde_json::Value::Array(a) => a.iter().for_each(|x| text_of(x, out)),
        serde_json::Value::Object(o) => o
            .iter()
            .filter(|(k, _)| !matches!(k.as_str(), "id" | "input" | "diffs" | "brief"))
            .for_each(|(_, x)| text_of(x, out)),
        _ => {}
    }
}

/// **Toute l'histoire du poste**, pas seulement ce que la base en a recopié :
/// titres, puis déroulés entiers, des onglets comme des archives. Tous les
/// mots doivent y être. Le plus récent d'abord, `limit` au plus.
pub fn search(store: &SharedStore, project_id: &str, query: &str, limit: usize) -> Result<Vec<Hit>, String> {
    let want = words(query);
    if want.is_empty() {
        return Ok(Vec::new());
    }
    let root = crate::projects::root_of(store, project_id)?;
    let logs = root.join(jsonfile::DIR).join("logs");
    let all = load(store, project_id)
        .into_iter()
        .map(|c| (c, false))
        .chain(archived_all(store, project_id).into_iter().map(|a| (a.conversation, true)))
        .filter(|(c, _)| c.kind.is_empty());
    let mut hits = Vec::new();
    for (c, archived) in all {
        let slug: String = c
            .id
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
            .collect();
        let file = logs.join(format!("transcript-{slug}.json"));
        let at = std::fs::metadata(&file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let title = fold(&c.title);
        let body = std::fs::read_to_string(&file)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .map(|v| {
                let mut s = String::new();
                text_of(&v, &mut s);
                s
            })
            .unwrap_or_default();
        let folded = fold(&body);
        if !want.iter().all(|w| title.contains(w.as_str()) || folded.contains(w.as_str())) {
            continue;
        }
        let snippet = want
            .iter()
            .find_map(|w| folded.find(w.as_str()))
            .map(|i| {
                // Le texte plié garde le même nombre de caractères que l'original.
                let start = folded[..i].chars().count().saturating_sub(80);
                body.chars().skip(start).take(220).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ")
            })
            .unwrap_or_default();
        hits.push(Hit { id: c.id, title: c.title, archived, snippet, at });
    }
    hits.sort_by(|a, b| b.at.cmp(&a.at));
    hits.truncate(limit);
    Ok(hits)
}

#[tauri::command(async)]
pub fn conversations_search(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    query: String,
) -> Result<Vec<Hit>, String> {
    search(&store, &project_id, &query, 20)
}

#[cfg(test)]
mod archive_tests {
    use super::*;

    #[test]
    fn la_recherche_ignore_accents_et_majuscules() {
        assert_eq!(words("Écran  d'Été x"), vec!["ecran", "d'ete"]);
        assert_eq!(fold("Ça"), "ca");
    }

    #[test]
    fn le_texte_d_un_deroule_ne_prend_que_ce_qui_se_lit() {
        let v = serde_json::json!([
            { "kind": "user", "text": "Le tunnel Cloudflare", "id": "toolu_x" },
            { "kind": "tool", "input": "{\"secret\": 1}", "title": "grep porte" }
        ]);
        let mut s = String::new();
        text_of(&v, &mut s);
        assert!(s.contains("tunnel Cloudflare") && s.contains("grep porte"));
        assert!(!s.contains("toolu_x") && !s.contains("secret"));
    }
}
