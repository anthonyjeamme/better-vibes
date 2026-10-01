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
    /// **Le cap de ce fil** : l'identifiant d'un sujet, ou vide.
    ///
    /// Rattaché, le fil reçoit le cadrage du sujet en tête de chaque tour, et
    /// l'agent ramène la discussion dessus au lieu de suivre la dérive. C'est
    /// une instruction, pas une barrière — la barrière n'existe pas, et
    /// prétendre le contraire serait mentir sur ce qu'un modèle sait tenir.
    ///
    /// Ça vit dans le dépôt parce que ça décrit la conversation, comme `keep` :
    /// rouvrir le projet ailleurs doit rendre le même cap.
    ///
    /// Un identifiant qui ne désigne plus rien est ignoré : supprimer un sujet
    /// ne touche pas aux fils, ils perdent seulement leur cap.
    #[serde(default)]
    pub subject: String,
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
            subject: String::new(),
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

/// Rattache un fil à un sujet, ou le détache — `subject` vide.
///
/// On ne vérifie pas que le sujet existe : le fichier des sujets peut être
/// édité à la main, et refuser ici obligerait à tenir les deux fichiers
/// synchronisés. Un identifiant mort ne fait rien, ce qui est la bonne réponse.
#[tauri::command(async)]
pub fn conversation_subject(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    subject: String,
) -> Result<Vec<Conversation>, String> {
    update(&store, &project_id, |list| {
        let Some(c) = list.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        c.subject = subject.trim().to_string();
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

        // **Le cap se transmet.** Un fil ouvert à côté d'un fil cadré travaille
        // sur la même chose : le détacher obligerait à le recadrer à la main,
        // et c'est le moment précis où personne ne le fait.
        let subject = list[at].subject.clone();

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
            subject,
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
        crate::acp::oneshot(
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

/// Réécrire une réponse en clair, sans rien lui enlever.
///
/// **La consigne de brièveté a deux façons d'être suivie**, et le modèle prend
/// systématiquement la mauvaise : plutôt que d'enlever des idées, il en serre
/// trois par phrase. Le message tient à l'écran et se relit trois fois. La
/// consigne de forme dans la situation (voir `situation.rs`) attaque la cause ;
/// ceci est le recours quand elle n'a pas suffi.
///
/// **Réécrire, pas résumer.** C'est la seule chose qui rende le geste sûr : si
/// le bouton pouvait couper, on n'oserait plus s'en servir sur un message qui
/// contient une mauvaise nouvelle — donc précisément là où on en a besoin. Le
/// texte d'origine reste affichable, c'est une bascule et pas un remplacement.
const CLEAR_PROMPT: &str = r#"Voici la réponse d'un agent de code à un développeur. Elle est juste, mais trop dense : plusieurs idées sont tassées dans les mêmes phrases, et il faut la relire pour la comprendre.

Réécris-la en clair. Six règles :

1. Ne perds RIEN. Ce n'est pas un résumé. Chaque fait, chiffre, nom de fichier, réserve, mauvaise nouvelle et question doit se retrouver dans ta version. Si tu hésites entre couper et rallonger, rallonge.
2. Une idée par paragraphe. Une phrase qui a besoin d'un tiret cadratin ou d'une incise pour tenir devient deux phrases.
3. La réponse à la question posée en premier, sur une ligne.
4. Le fait avant l'interprétation.
5. Aucune image, aucune métaphore, aucun terme inventé. Nomme les choses. Si l'original dit « l'étage 2 », écris ce que c'est.
6. Garde la langue de l'original, son balisage Markdown, et à l'identique : les chiffres, les chemins de fichiers, les identifiants et les extraits de code.

Ne commente pas ton travail, n'annonce rien, ne mets pas de titre au-dessus. Rends le texte réécrit, et rien d'autre.

Le texte :
"#;

/// Le bouton « rendre plus clair », posé sur la dernière réponse.
///
/// **Par un agent jetable, pas par un tour du fil.** Rendre un texte clair ne
/// demande pas la conversation, seulement le texte : un tour de l'agent
/// relirait 200 000 jetons de contexte pour un travail qui n'en a pas besoin.
/// Quelques centimes contre une vingtaine.
///
/// **Et chaque clic laisse une ligne dans `usage.jsonl`**, puisque c'est ce que
/// `oneshot` fait de ses agents jetables (voir `usage.rs`). Rien à instrumenter :
/// le compteur d'obscurité est un effet de bord du chemin le moins cher. C'est
/// lui qui dira si la consigne de forme fait son travail — sans quoi ce bouton
/// serait un pansement agréable qui empêche de soigner la cause.
#[tauri::command]
pub async fn conversation_clarify(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    text: String,
) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("rien à réécrire".into());
    }

    let cwd = crate::projects::root_of(&store, &project_id)?
        .to_string_lossy()
        .to_string();

    // **Pas de troncature.** Un message coupé au milieu serait réécrit comme
    // s'il finissait là, et la règle « ne perds rien » deviendrait un mensonge.
    // Une réponse d'agent tient de toute façon en quelques milliers de jetons.
    let prompt = format!("{CLEAR_PROMPT}{text}");

    let handle = app.clone();
    // Sonnet et pas Haiku : c'est une tâche d'écriture, et le risque n'est pas
    // la lenteur, c'est qu'une nuance soit aplatie par un modèle pressé.
    let said = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "clarify",
            &prompt,
            Some("sonnet"),
            std::time::Duration::from_secs(120),
        )
    })
    .await
    .map_err(|e| format!("réécriture interrompue : {e}"))??;

    let out = said.trim().to_string();
    if out.is_empty() {
        return Err("réécriture vide".into());
    }
    Ok(out)
}
