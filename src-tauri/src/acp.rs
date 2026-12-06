//! ACP (Agent Client Protocol) client.
//!
//! JSON-RPC 2.0 in delimited lines over stdin/stdout, the agent runs as a
//! subprocess. Three directions of travel:
//!   - client → agent: `initialize`, `session/new`, `session/prompt`…
//!   - agent → client: `fs/read_text_file`, `session/request_permission`…
//!   - notifications: `session/update`, forwarded to the UI as they come.
//!
//! The prompt turn is **not** blocking on the command side: it goes off in a
//! thread and its end reaches the UI through the `acp://turn-end` event.
//! Otherwise the command would stay open for minutes.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, Manager};
use crate::held::held;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Au bout de combien de **silence** un tour est considéré comme perdu.
///
/// Ce n'est pas une durée maximale de tour, et c'est tout le point. Il y en
/// avait une — trente minutes en dur, arrivée avec le fichier au premier
/// commit, sans un mot pour la justifier. Un tour d'une heure et demie qui
/// avance la franchissait, l'interface affichait « tour sans réponse » sous un
/// agent qui travaillait toujours, et comme l'entrée d'attente était retirée
/// juste après, la vraie fin ne trouvait plus personne : ce tour ne se
/// terminait jamais.
///
/// Trente minutes de mutisme, donc, à la place. Un tour de trois heures qui
/// parle n'est pas une panne ; une demi-heure sans une ligne en est une. Et le
/// seuil ne perd rien de ce que l'ancien plafond attrapait : tout tour qu'il
/// coupait était déjà muet depuis au moins aussi longtemps.
const MUTE: Duration = Duration::from_secs(30 * 60);

type Pending = Arc<Mutex<HashMap<i64, SyncSender<Result<Value, Value>>>>>;

pub struct Agent {
    child: Child,
    /// L'entrée du fil d'écriture, pas le tuyau. Voir `spawn_writer` : c'est ce
    /// remplacement qui a supprimé le gel quotidien.
    stdin: Sender<Value>,
    next_id: Arc<AtomicI64>,
    pending: Pending,
    pub session_id: String,
    /// The agent's text accumulated over the current turn.
    /// Lets a turn be **self-sufficient**: its end carries what was said,
    /// without the interface having to rebuild it.
    turn_text: Arc<Mutex<String>>,
    /// The session's folder, to know whether a start request is about the same
    /// thing.
    pub cwd: String,
    /// The project the session speaks for.
    pub project_id: String,
    /// Opening replies, returned as they came if the session is asked for again.
    pub info: Value,
    /// La dernière fois que quelque chose est passé par ce tuyau, dans un sens
    /// ou dans l'autre. C'est ce qui décide qui part quand on est à l'étroit —
    /// voir `reclaim`. Partagé avec le fil de lecture : une notification
    /// pendant un long tour est une preuve de vie autant qu'un envoi.
    touched: Arc<AtomicI64>,
    /// **Quel processus, et pas seulement quelle conversation.**
    ///
    /// Une conversation en voit plusieurs au fil de sa vie : celui qui perd la
    /// course de démarrage, celui qu'on remplace parce que son dossier a
    /// changé, celui que le recyclage ferme. Tous parlent sur le même canal,
    /// qui ne porte que l'identifiant du fil — alors la mort de l'un se lisait
    /// comme la mort du fil, y compris quand le fil était vivant et en train de
    /// répondre. Ce numéro dit de qui vient l'annonce ; l'interface garde celui
    /// de l'agent qu'on lui a rendu et ignore les autres.
    epoch: u64,
}

/// Le numéro du prochain processus. Monotone pour toute l'application : deux
/// conversations n'ont jamais le même, donc un événement mal aiguillé ne peut
/// pas se faire passer pour le bon.
static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);

/// Le dernier processus **retenu** pour chaque fil (`projet/conversation`).
///
/// L'interface ne peut pas le savoir seule. Quand l'agent a été recyclé, le
/// message suivant le rallume ici même (`reboot`), sans que la fenêtre ait
/// rien demandé : elle garde l'ancien numéro. Or sur une machine chargée le
/// recyclé met des secondes à mourir — sa fin arrivait pendant que le nouveau
/// travaillait, portait le numéro que la fenêtre connaissait, et le bandeau
/// « l'agent s'est arrêté en plein tour » couvrait un agent qui répondait.
///
/// Écrit à l'insertion dans `AcpState`, jamais effacé : un agent recyclé
/// qu'on n'a pas remplacé reste le dernier retenu, et sa mort compte. Un
/// verrou à part et non celui des conversations : la fin du fil de lecture ne
/// doit attendre personne.
static CURRENT: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

/// Ce processus est-il encore celui qui parle pour son fil ?
fn is_current(key: &str, epoch: u64) -> bool {
    held(&CURRENT)
        .as_ref()
        .and_then(|m| m.get(key))
        .is_none_or(|e| *e == epoch)
}

/// Les tours en cours, par conversation — ce que `acp://turn-start` a dit et
/// que `acp://turn-end` n'a pas encore défait.
///
/// **Un événement ne s'entend qu'une fois, et seulement de qui écoute déjà.**
/// Une fenêtre qui se branche au flux pendant un tour — la grille d'un projet
/// qu'on ouvre, une fenêtre qui démarre son premier fil — reçoit les morceaux
/// de ce tour mais n'a jamais reçu son départ : elle le donnait pour terminé
/// pendant que l'agent commitait et poussait. Elle vient lire ici ce qu'elle a
/// manqué (`acp_turning`).
static TURNING: Mutex<Option<HashMap<String, u32>>> = Mutex::new(None);

fn turn_began(conversation: &str) {
    *held(&TURNING)
        .get_or_insert_with(HashMap::new)
        .entry(conversation.to_string())
        .or_insert(0) += 1;
}

fn turn_ended(conversation: &str) {
    if let Some(m) = held(&TURNING).as_mut() {
        if let Some(n) = m.get_mut(conversation) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                m.remove(conversation);
            }
        }
    }
}

/// Les conversations qui ont un tour en cours, avec combien.
fn turning() -> HashMap<String, u32> {
    held(&TURNING).clone().unwrap_or_default()
}

#[tauri::command]
pub fn acp_turning() -> HashMap<String, u32> {
    turning()
}

/// One agent **per conversation**.
///
/// A conversation starts from several places and stays local (charter §2): so
/// it is multi-session by nature. And since it holds nothing exclusively — the
/// session reloads through `session/load` — an agent process is a **cache, not
/// the truth**. We can let them be born on demand and die without losing
/// anything.
#[derive(Default)]
pub struct AcpState(pub Mutex<HashMap<String, Agent>>);

// ------------------------------------------------------------- le recyclage

/* **Un agent ouvert et oublié est une facture, pas un service.**
 *
 * Le commentaire au-dessus dit depuis toujours qu'un agent est un cache et
 * qu'il peut « mourir sans qu'on perde rien ». C'était vrai, et personne ne
 * l'avait jamais fait mourir : le seul moyen de tuer un agent était de fermer
 * son onglet, sa fenêtre, ou l'application. Ouvrir douze conversations dans la
 * journée, c'était donc douze processus Node — et douze `claude` derrière eux —
 * vivants jusqu'au soir.
 *
 * Mesuré sur la machine où ça a cassé : douze agents pour **une** instance,
 * huit gigaoctets de `claude` plus six de `node`. Avec deux better-vibes
 * ouverts, la charge validée de la machine était dépassée, Windows a dû agrandir
 * son fichier d'échange, et les deux interfaces se sont figées ensemble. Tuer
 * l'une a rendu l'autre à la vie : ce n'était pas un verrou partagé, c'était de
 * la mémoire rendue.
 *
 * D'où ce qui suit : un plafond, une péremption, et un balayage régulier. Ce
 * qu'on recycle est reconstruit au message suivant par `session/load`, avec
 * tout son contexte — c'est la promesse que le cache tenait déjà. */

/// Combien d'agents vivants en même temps, quand la machine est à l'aise.
///
/// Six, parce que c'est plus que ce que quiconque suit des yeux et bien moins
/// que ce qu'on accumulait. Un agent coûte environ un gigaoctet, tout compris.
const MAX_LIVE: usize = 6;

/// Et quand elle ne l'est plus. Deux : le fil qu'on regarde, et celui qui
/// travaille pendant ce temps.
const MAX_TIGHT: usize = 2;

/// Au bout de combien de silence un agent n'est plus qu'une facture.
///
/// Vingt minutes : assez pour qu'aller déjeuner ne coûte pas un rechargement de
/// session, assez peu pour qu'une journée n'en empile pas douze.
const IDLE: Duration = Duration::from_secs(20 * 60);

/// À l'étroit, on ne garde pas ce qui ne sert pas.
const IDLE_TIGHT: Duration = Duration::from_secs(2 * 60);

/// Tous les combien on repasse. Le balayage est ce qui compte vraiment : sans
/// lui, rien ne serait jamais recyclé dans le cas réel — ouvrir douze onglets
/// le matin, puis travailler dans deux.
const SWEEP: Duration = Duration::from_secs(60);

/// Une horloge monotone commune, en millisecondes depuis le premier appel.
///
/// `Instant` ne se range pas dans un atomique, et c'est un atomique qu'il faut :
/// le fil de lecture marque l'activité à chaque ligne reçue, sans jamais prendre
/// un verrou que quelqu'un d'autre pourrait tenir.
fn ticks() -> i64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as i64
}

/// Ferme les agents dont plus personne n'a besoin.
///
/// `keep` est celui qu'on vient d'ouvrir ou dont on va se servir : il ne part
/// jamais, quel que soit le compte.
///
/// **Ce qui ne part jamais non plus : un agent occupé.** « Occupé » se lit dans
/// `pending`, qui porte l'identifiant du tour tant que le tour dure. Aucun
/// nouveau registre à tenir, donc aucun registre à oublier de mettre à jour.
fn reclaim(app: &AppHandle, keep: Option<&str>) {
    let state = app.state::<AcpState>();
    let tight = crate::mem::tight();
    let (max, idle) = if tight {
        (MAX_TIGHT, IDLE_TIGHT)
    } else {
        (MAX_LIVE, IDLE)
    };
    let now = ticks();

    // Les condamnés sortent de la carte sous le verrou et meurent dehors :
    // `taskkill` prend une demi-seconde, et ce verrou est celui de *toutes* les
    // conversations.
    let mut doomed: Vec<(String, Child)> = Vec::new();
    {
        let mut guard = held(&state.0);

        // D'abord les morts : un agent tombé tout seul occupait sa place dans
        // le compte, et on aurait recyclé un vivant pour lui faire de la place.
        let mut gone: Vec<String> = Vec::new();
        for (key, agent) in guard.iter_mut() {
            if !matches!(agent.child.try_wait(), Ok(None)) {
                gone.push(key.clone());
            }
        }
        for key in gone {
            if let Some(agent) = guard.remove(&key) {
                doomed.push((key, agent.child));
            }
        }

        // Puis les inactifs. « Occupé » se lit dans `pending` : le verrou de
        // l'agent se prend sous celui de la carte, comme partout ailleurs ici —
        // jamais l'inverse, sans quoi on écrirait le gel qu'on cherche à
        // supprimer.
        let idlers: Vec<(String, i64)> = guard
            .iter()
            .filter(|(k, a)| Some(k.as_str()) != keep && held(&a.pending).is_empty())
            .map(|(k, a)| (k.clone(), a.touched.load(Ordering::Relaxed)))
            .collect();

        for key in choose(idlers, guard.len(), max, idle.as_millis() as i64, now) {
            if let Some(agent) = guard.remove(&key) {
                doomed.push((key, agent.child));
            }
        }
    }

    for (key, child) in doomed {
        log::info!(
            "[acp] `{key}` recyclé{} : sa session est sur le disque, elle repart au message suivant.",
            if tight { ", la machine est à l'étroit" } else { "" }
        );
        kill_tree_detached(child);
    }
}

/// Qui part, parmi ceux qui peuvent partir.
///
/// Séparé de `reclaim` parce que c'est la seule partie qui décide, et qu'elle
/// se vérifie sans processus ni carte : on lui donne des candidats et une
/// heure, elle rend des noms. `live` est le nombre total d'agents, occupés
/// compris — c'est lui qu'on ramène sous le plafond, pas le nombre de
/// candidats.
///
/// Deux raisons de partir, et la seconde ne se voit qu'après le tri :
///   - **périmé** : rien n'est passé par ce tuyau depuis `idle_ms` ;
///   - **de trop** : on dépasse le plafond, et c'est le plus ancien qui cède.
fn choose(
    mut idlers: Vec<(String, i64)>,
    live: usize,
    max: usize,
    idle_ms: i64,
    now: i64,
) -> Vec<String> {
    // Du plus ancien au plus récent. Le tri est ce qui rend l'arrêt correct :
    // dès qu'on tombe sur un agent trop frais pour être périmé, ceux d'après le
    // sont encore moins, et si le plafond est tenu il n'y a plus rien à faire.
    idlers.sort_by_key(|(_, t)| *t);

    let mut live = live;
    let mut out = Vec::new();
    for (key, touched) in idlers {
        let stale = now.saturating_sub(touched) >= idle_ms;
        if !stale && live <= max {
            break;
        }
        out.push(key);
        live -= 1;
    }
    out
}

/// Le balayage, sur son propre fil.
///
/// **Il ne suffit pas de recycler à l'ouverture.** Le cas qui a coûté une
/// session n'est pas « on ouvre sans fin » — c'est « on ouvre douze fils le
/// matin, puis on travaille dans deux ». Sans passage régulier, les dix autres
/// ne sont jamais rappelés à personne et vivent jusqu'au soir.
pub fn sweep(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(SWEEP);
        reclaim(&app, None);
        // Et ce que le recyclage n'a pas pu tuer : l'agent mort tout seul a
        // rendu son numéro avant qu'on ne le lise, et le moteur qu'il tenait
        // n'est plus rattaché à personne. Rien d'autre ne repasse le chercher.
        // Sans effet sous Windows, où le Job Object ne laisse rien traîner.
        crate::jobs::reap();
    });
}

/// Session ids, **per conversation**. Lives in the app's config: this isn't
/// work state, it's a pointer to an agent session. It's what removes `--resume`:
/// a column reopens its own on its own.
fn sessions_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("sessions.json"))
}

/// An entry may be the old shape — a plain string — or the new one, which also
/// says **what the session is for**.
fn entry_id(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Object(_) => v.get("id").and_then(Value::as_str).map(str::to_string),
        _ => None,
    }
}

/// Ce qui est écrit pour cette conversation, tel quel.
fn pointer(app: &AppHandle, key: &str) -> Option<Value> {
    match pointer_checked(app, key) {
        Ok(entry) => entry,
        Err(e) => {
            log::warn!("[acp] pointeur de `{key}` illisible : {e}");
            None
        }
    }
}

/// Tout le fichier des pointeurs : `{}` s'il n'existe pas encore, une erreur
/// s'il existe mais ne se lit pas.
fn pointers(app: &AppHandle) -> Result<Value, String> {
    let path = sessions_file(app).ok_or("dossier de configuration introuvable")?;
    match crate::fsx::read_text(&path).map_err(|e| format!("lecture de {}: {e}", path.display()))? {
        None => Ok(json!({})),
        Some(raw) => serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("{} illisible : {e}", path.display())),
    }
}

/// **Pas de pointeur, ou pointeur illisible : deux réponses différentes.**
///
/// Les confondre, c'est ce qui a vidé huit fils le 4 décembre : un fichier
/// refusé une fraction de seconde se lisait « ce fil n'a pas de session », on
/// en ouvrait une neuve, et elle remplaçait la vraie au pointeur.
fn pointer_checked(app: &AppHandle, key: &str) -> Result<Option<Value>, String> {
    Ok(pointers(app)?.get(key).cloned())
}

/// The session a conversation should open, and **how**.
///
/// `true` means the id is not ours: it is somebody else's session, and we are
/// to branch off it rather than reload it. The distinction lives in the pointer
/// file because that is where the answer to “what do I open” already lives, and
/// because a fork ordered just before a crash must still happen on reopening —
/// the work was promised, the tab exists, and there is nowhere else to keep
/// that promise.
fn remembered_session(entry: &Value) -> Option<(String, bool)> {
    let fork = entry.get("fork").and_then(Value::as_bool).unwrap_or(false);
    entry_id(entry).map(|id| (id, fork))
}

/// L'entrée telle qu'elle doit ressortir après une ouverture.
///
/// **On réécrit, on ne remplace pas.** Ce pointeur est réécrit à chaque
/// ouverture — c'est son travail, l'identifiant de session change. Mais il porte
/// aussi ce que l'humain a réglé sur ce fil, et repartir d'un objet neuf
/// l'effaçait à chaque démarrage : on choisissait un modèle, on relançait
/// l'application, et on écrivait au modèle d'usine sans que rien ne le dise.
fn kept(previous: Option<&Value>, session_id: &str, kind: &str) -> Value {
    let mut entry = json!({ "id": session_id, "kind": kind });
    if let Some(config) = previous.and_then(|e| e.get("config")) {
        entry["config"] = config.clone();
    }
    if let Some(dir) = previous.and_then(|e| e.get("dir")) {
        entry["dir"] = dir.clone();
    }
    entry
}

/// `dir` à `None` garde celui qui était écrit : l'adoption ne le connaît pas,
/// c'est l'ouverture qui le lira dans la session.
fn remember_session(app: &AppHandle, key: &str, session_id: &str, kind: &str, dir: Option<&str>) {
    let _one = held(&POINTERS);
    let mut entry = kept(pointer(app, key).as_ref(), session_id, kind);
    if let Some(dir) = dir {
        entry["dir"] = Value::String(dir.to_string());
    }
    write_pointer(app, key, entry);
}

/// **Le pointeur se répare à chaque message.**
///
/// Il n'était écrit qu'à l'ouverture. Une écriture ratée à ce moment-là, et le
/// fil travaillait des heures sur une session que rien ne retenait : au
/// redémarrage suivant, il rouvrait sur une neuve, vide. On vérifie donc à
/// chaque message que le pointeur désigne bien la session à qui l'on parle —
/// une lecture quand tout va bien, une écriture sinon.
fn reassert_pointer(app: &AppHandle, key: &str, session_id: &str) {
    if session_id.is_empty() {
        return;
    }
    let _one = held(&POINTERS);
    let previous = pointer(app, key);
    if previous.as_ref().and_then(entry_id).as_deref() == Some(session_id)
        && previous.as_ref().and_then(|e| e.get("fork")).is_none()
    {
        return;
    }
    let kind = previous
        .as_ref()
        .and_then(|e| e.get("kind").and_then(Value::as_str))
        .unwrap_or("conversation")
        .to_string();
    log::warn!("[acp] pointeur de `{key}` réparé : il ne désignait pas la session en cours");
    write_pointer(app, key, kept(previous.as_ref(), session_id, &kind));
}

/// Le dossier où lancer l'agent d'un fil : la racine du projet, ou l'un de ses
/// sous-dossiers.
///
/// **La session d'abord, le pointeur ensuite.** Une session existante ne se
/// rouvre que depuis le dossier où elle est née — Claude Code la range sous ce
/// dossier-là, et `session/load` lancé ailleurs ne la trouve pas. C'est donc son
/// fichier qui décide, y compris pour une session du terminal qu'on adopte, ou
/// pour un fork, qui lit celle du parent. Le `dir` du pointeur ne sert qu'à un
/// fil qui n'a pas encore de session : un fil neuf ouvert dans un sous-dossier,
/// ou un fil remis à zéro qui y reste.
///
/// Un dossier disparu ou qui sortirait du projet ramène à la racine : un fil qui
/// s'ouvre au mauvais endroit se voit et se corrige, un fil qui ne s'ouvre pas
/// bloque.
///
/// Rend `(racine, dossier)` : la racine reste la limite des fichiers que
/// l'agent obtient par nous, même lancé plus bas.
fn cwd_for(app: &AppHandle, project_id: &str, key: &str) -> Result<(String, String), String> {
    let root = {
        let store = app.state::<crate::projects::SharedStore>();
        let guard = held(&store);
        guard
            .get(project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
    };
    let entry = pointer(app, key);
    let dir = entry
        .as_ref()
        .and_then(entry_id)
        .and_then(|id| crate::sessions::session_cwd(&root, &id))
        .and_then(|c| crate::sessions::relative(&root, &c))
        .or_else(|| {
            entry
                .as_ref()
                .and_then(|e| e.get("dir"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let root_s = root.to_string_lossy().to_string();
    Ok((root_s.clone(), subdir(&root_s, &dir).unwrap_or(root_s)))
}

/// `root/dir`, s'il existe et reste dans le projet. `None` pour la racine
/// elle-même.
fn subdir(root: &str, dir: &str) -> Option<String> {
    if dir.is_empty() {
        return None;
    }
    let full = within(root, dir).filter(|p| p.is_dir());
    if full.is_none() {
        log::warn!("[acp] dossier `{dir}` introuvable ou hors du projet : on ouvre à la racine");
    }
    full.map(|p| p.to_string_lossy().to_string())
}

/// Les réglages retenus, **dans l'ordre où il faut les reposer**.
///
/// Le modèle d'abord, et ce n'est pas cosmétique : c'est lui qui décide quels
/// niveaux d'effort existent, et l'adaptateur rabat l'effort sur ce que le
/// nouveau modèle propose (`acp-agent.js`, autour de `EFFORT_CONFIG_ID`). Posé
/// dans l'autre sens, l'effort qu'on vient de rendre serait écrasé par le
/// changement de modèle qui le suit.
fn config_in(entry: Option<&Value>) -> Vec<(String, String)> {
    let Some(map) = entry.and_then(|e| e.get("config")).and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out: Vec<(String, String)> = map
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
        .collect();
    out.sort_by_key(|(id, _)| if id == "model" { 0 } else { 1 });
    out
}

fn remembered_config(app: &AppHandle, key: &str) -> Vec<(String, String)> {
    config_in(pointer(app, key).as_ref())
}

/// Retient un réglage de session, pour la prochaine ouverture du fil.
///
/// À côté de l'identifiant de session, dans le même fichier : c'est déjà « ce
/// qu'il faut savoir pour rouvrir cette conversation-là », et la durée de vie
/// est exactement la même — l'entrée disparaît avec le fil.
fn remember_config(app: &AppHandle, key: &str, config_id: &str, value: &str) {
    let _one = held(&POINTERS);
    let mut entry = pointer(app, key).unwrap_or_else(|| json!({}));
    // Un pointeur de l'ancienne forme est une simple chaîne : on ne peut rien y
    // ranger, et l'ouverture suivante le remettra en objet.
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    let config = obj.entry("config").or_insert_with(|| json!({}));
    let Some(config) = config.as_object_mut() else {
        return;
    };
    config.insert(config_id.to_string(), Value::String(value.to_string()));
    write_pointer(app, key, entry);
}

/// Les réglages d'un fil, dits à toutes les fenêtres.
///
/// L'agent ne les pousse lui-même (`config_option_update`) que quand ils
/// bougent en cours de route ; à l'ouverture et après un choix, ils voyagent
/// dans une *réponse*, que seul l'appelant lit. Or le pont du téléphone
/// (`bridge.ts`) doit les connaître pour les publier, et la fenêtre du fil doit
/// voir un modèle choisi depuis le téléphone.
/// Les réglages rendus par l'agent, rangés dans ce que `boot` rend à qui
/// arrive après.
///
/// `info` date de l'ouverture : une fenêtre qui rouvre l'onglet, ou qui perd la
/// course du démarrage, le reçoit tel quel. Sans cette mise à jour elle
/// affichait le modèle d'usine sur une session passée à un autre.
fn refresh_info(app: &AppHandle, key: &str, options: Option<&Value>) {
    let Some(options) = options else { return };
    let state = app.state::<AcpState>();
    let mut guard = held(&state.0);
    if let Some(session) = guard
        .get_mut(key)
        .and_then(|a| a.info.get_mut("session"))
        .and_then(Value::as_object_mut)
    {
        session.insert("configOptions".into(), options.clone());
    }
}

fn announce_config(app: &AppHandle, conversation: &str, options: Option<&Value>) {
    if let Some(options) = options {
        let _ = app.emit(
            "acp://config",
            json!({ "conversation": conversation, "configOptions": options }),
        );
    }
}

/// « À l'ouverture, détache-toi de cette session-là. »
///
/// On n'appelle pas `session/fork` ici : il faudrait un processus, et le seul
/// qui tourne est celui du parent — il y ferait naître un moteur complet dont
/// personne ne se servirait jamais, en plus de celui que l'enfant ouvrira. On
/// écrit l'intention, et c'est le processus de l'enfant qui la réalise, une
/// fois, chez lui.
fn remember_fork(app: &AppHandle, key: &str, parent_session: &str) {
    let _one = held(&POINTERS);
    write_pointer(
        app,
        key,
        json!({ "id": parent_session, "kind": "conversation", "fork": true }),
    );
}

/// **Un seul écrivain à la fois sur le fichier des pointeurs.**
///
/// Chaque écriture relit tout le fichier, change une entrée et le réécrit. Deux
/// fils qui s'ouvrent ensemble — quatre colonnes au lancement, ou une rafale de
/// fils ouverts par l'assistant vocal — lisaient le même état, et le second à
/// écrire effaçait ce que le premier venait de poser : un pointeur de session,
/// ou le modèle choisi. Le fil perdait alors sa mémoire, ou revenait au modèle
/// d'usine, au prochain rallumage. À tenir de la lecture à l'écriture.
static POINTERS: Mutex<()> = Mutex::new(());

/// À appeler en tenant `POINTERS`.
fn write_pointer(app: &AppHandle, key: &str, entry: Value) {
    edit_pointers(app, key, |obj| {
        obj.insert(key.to_string(), entry);
    });
}

/// Relit, change, réécrit — **ou ne touche à rien.**
///
/// Un fichier illisible se lisait `{}`, et l'écriture qui suivait le
/// remplaçait par la seule entrée du moment : tous les autres fils perdaient
/// leur session d'un coup. Et l'échec d'écriture était avalé : le fil
/// travaillait sur une session que rien ne retenait. Les deux se disent
/// maintenant au journal, et la lecture refusée n'écrase plus rien.
fn edit_pointers(app: &AppHandle, key: &str, change: impl FnOnce(&mut serde_json::Map<String, Value>)) {
    let Some(path) = sessions_file(app) else { return };
    let mut map = match pointers(app) {
        Ok(map) => map,
        Err(e) => {
            log::warn!("[acp] pointeur de `{key}` non écrit, le fichier ne se lit pas : {e}");
            return;
        }
    };
    let Some(obj) = map.as_object_mut() else {
        log::warn!("[acp] pointeur de `{key}` non écrit : {} n'est pas un objet", path.display());
        return;
    };
    change(obj);
    if let Err(e) = crate::fsx::write_atomic(&path, map.to_string()) {
        log::warn!("[acp] pointeur de `{key}` non écrit : {e}");
    }
}

/// What each session we opened is for, by id.
///
/// It's what stops us offering a task execution thread as if it were a
/// conversation: it has no interlocutor, you don't come back to it, and seeing
/// it in the resume list helps nobody.
/// La session de chaque conversation : **clé d'onglet → identifiant**.
///
/// Le jumeau de `session_kinds`, dans l'autre sens. Celui-là part d'une session
/// et dit à quoi elle sert ; celui-ci part d'un onglet et dit où aller lire.
/// C'est ce qu'il faut pour peser un fil sans l'ouvrir : le poids et l'heure du
/// dernier tour sont dans le transcript, sur le disque, et le seul chaînon
/// manquant était ce pointeur.
///
/// Les forks sont exclus. Leur pointeur porte encore la session du **parent** —
/// c'est son rôle, l'enfant ne connaît la sienne qu'après s'être ouvert — et
/// peser le parent en croyant peser l'enfant serait un chiffre faux plutôt
/// qu'une absence de chiffre.
pub fn session_ids(app: &AppHandle) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(Value::Object(map)) = pointers(app) else {
        return out;
    };
    for (key, v) in map {
        if v.get("fork").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        if let Some(id) = entry_id(&v) {
            out.insert(key, id);
        }
    }
    out
}

/// La session d'un seul onglet, forks exclus pour la même raison.
pub fn session_of(app: &AppHandle, key: &str) -> Option<String> {
    let entry = pointer(app, key)?;
    if entry.get("fork").and_then(Value::as_bool).unwrap_or(false) {
        return None;
    }
    entry_id(&entry)
}

pub fn session_kinds(app: &AppHandle) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(Value::Object(map)) = pointers(app) else {
        return out;
    };
    for v in map.values() {
        if let Some(id) = entry_id(v) {
            let kind = v
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("conversation");
            out.insert(id, kind.to_string());
        }
    }
    out
}

/// On oublie la session, **pas le dossier** : repartir à zéro dans `research/`
/// ne veut pas dire repartir à la racine.
fn forget_session(app: &AppHandle, key: &str, dir: &str) {
    let _one = held(&POINTERS);
    edit_pointers(app, key, |obj| {
        if dir.is_empty() {
            obj.remove(key);
        } else {
            obj.insert(key.to_string(), json!({ "dir": dir }));
        }
    });
}

/// The adapter's script.
///
/// **Resources first.** An installed application has no `node_modules` beside
/// it: the adapter ships with it, in its resources. We only discovered that by
/// installing for real — in development, walking up from the current folder
/// always found it, and its absence didn't show.
///
/// The walk up stays, second, because it serves in development: it takes what
/// is installed in the repository rather than a frozen copy.
fn agent_script(app: &AppHandle) -> Option<PathBuf> {
    let rel = Path::new("node_modules")
        .join("@agentclientprotocol")
        .join("claude-agent-acp")
        .join("dist")
        .join("index.js");

    if let Ok(res) = app.path().resource_dir() {
        let bundled = res.join("vendor").join(&rel);
        if bundled.is_file() {
            return Some(bundled);
        }
    }

    let mut dir = std::env::current_dir().ok()?;
    loop {
        let candidate = dir.join(&rel);
        if candidate.is_file() {
            return Some(candidate);
        }
        if !dir.pop() {
            return None;
        }
    }
}

/// The engine: the Claude Code executable installed on the machine.
///
/// **We don't bundle it.** The SDK publishes it as an optional per-platform
/// dependency and it weighs 253 MB — a quarter of a gigabyte in every
/// installer, and on every update, for a binary the user already has. The
/// adapter accepts being pointed at another one through
/// `CLAUDE_CODE_EXECUTABLE`: that's what we do.
///
/// Accepted consequence: better-vibes **requires Claude Code installed**. That
/// is honest — it's a workshop on top of it, not a replacement — and its
/// absence is stated clearly rather than showing up as a crash.
pub(crate) fn claude_exe() -> Option<PathBuf> {
    // What the user decided comes before anything we might find.
    if let Some(set) = std::env::var_os("CLAUDE_CODE_EXECUTABLE") {
        let p = PathBuf::from(set);
        if p.is_file() {
            return Some(p);
        }
    }

    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);

    let name = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(h) = &home {
        // The native installer's location, on all three systems.
        candidates.push(h.join(".local").join("bin").join(name));
        if cfg!(windows) {
            candidates.push(h.join("AppData").join("Local").join("Programs").join("claude").join(name));
        }
    }
    if !cfg!(windows) {
        candidates.push(PathBuf::from("/usr/local/bin/claude"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/claude"));
    }

    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }

    // Last, the PATH — but **the real file**, not a `.cmd` shim the SDK
    // wouldn't know how to launch.
    if let Some(found) = in_path(std::env::var_os("PATH").as_deref(), name) {
        return Some(found);
    }

    // And the shell's, for an install we don't have a fixed location for — via
    // npm under a version manager, say. The graphical launch inherits nothing
    // (see `login_path`); here it only bites people whose Claude Code isn't in
    // one of the three places above, which is why it took longer to see.
    #[cfg(not(windows))]
    return crate::shellpath::login_path().and_then(|p| in_path(Some(p), name));
    #[cfg(windows)]
    return None;
}

/// A directory list, searched for one name. `None` if the list is `None`.
fn in_path(list: Option<&std::ffi::OsStr>, name: &str) -> Option<PathBuf> {
    std::env::split_paths(list?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

/// Node, found the way Claude Code is: by looking, not by hoping.
///
/// It used to be `Command::new("node")` — the inherited `PATH` and nothing
/// else. On a Mac opened from the Finder that `PATH` holds four system
/// directories, and the onboarding screen said “not found” to someone who had
/// just typed `node` in a terminal and watched it answer.
///
/// `PATH` is repaired at startup now (`shellpath::repair`), so the first lookup
/// below is usually enough. What follows is the net for a machine whose shell
/// couldn't be asked — and it stays, because being told “Node is missing” when
/// it isn't is the failure that makes someone uninstall.
pub(crate) fn node_exe() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };

    if let Some(found) = in_path(std::env::var_os("PATH").as_deref(), name) {
        return Some(found);
    }

    // Fixed layouts, for when even the shell can't say: an rc file that failed,
    // a package installed system-wide, a shell we don't know.
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    let mut candidates: Vec<PathBuf> = Vec::new();

    if cfg!(windows) {
        candidates.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        if let Some(h) = &home {
            candidates.push(h.join(r"AppData\Local\Programs\nodejs\node.exe"));
        }
    } else {
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
        candidates.push(PathBuf::from("/usr/local/bin/node"));
        candidates.push(PathBuf::from("/opt/local/bin/node"));
        if let Some(h) = &home {
            candidates.push(h.join(".volta/bin/node"));
            candidates.push(h.join(".asdf/shims/node"));
            candidates.push(h.join(".local/share/mise/shims/node"));
            // nvm keeps one directory per version and no stable name: we take
            // the last in alphabetical order, which is close enough to the most
            // recent, and only ever used when everything above failed.
            if let Ok(dir) = std::fs::read_dir(h.join(".nvm/versions/node")) {
                let mut versions: Vec<PathBuf> = dir.flatten().map(|e| e.path()).collect();
                versions.sort();
                candidates.extend(versions.into_iter().rev().map(|v| v.join("bin/node")));
            }
        }
    }

    candidates.into_iter().find(|p| p.is_file())
}

/// What we say when it's missing. One sentence, and what to do.
const NO_CLAUDE: &str = "Claude Code is not installed on this machine. Install it from claude.com/download, then restart better-vibes.";

/// The other prerequisite, and the only one whose absence went unsaid.
///
/// The ACP adapter is JavaScript: it needs Node to run. Without it, all we
/// showed was “cannot start the agent: program not found” — in French inside an
/// English interface, naming neither what was missing nor what to do. It's the
/// first screen of someone who has just installed, and it's where they give up.
const NO_NODE: &str =
    "Node is not installed on this machine. The ACP adapter runs on it. Install it from nodejs.org, then restart better-vibes.";

/// Turns a launch failure into something actionable.
///
/// `NotFound` on `node` means one thing only, and it's fixable in a minute: we
/// may as well name it rather than return the system's error.
fn spawn_failed(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        NO_NODE.to_string()
    } else {
        format!("could not start the agent: {e}")
    }
}

/// **Personne n'écrit dans le tuyau de l'agent. On dépose, un fil écrit.**
///
/// C'est le correctif d'un gel qui revenait deux fois par jour, et il vaut la
/// peine d'être raconté, parce que le code d'avant avait l'air raisonnable.
///
/// Avant, `write_msg` prenait un `Mutex<ChildStdin>` et écrivait. Or **une
/// écriture de tuyau n'a pas de délai d'attente** : elle rend la main quand le
/// lecteur d'en face a consommé, et pas avant. Deux conséquences, qui se sont
/// rejointes.
///
/// D'abord l'interblocage à deux tuyaux, classique et entièrement de notre
/// fait. La boucle de lecture répondait aux demandes de l'agent **depuis la
/// boucle elle-même** : sur `fs/read_text_file`, elle renvoyait le contenu
/// entier du fichier dans `stdin`. Un fichier plus gros que le tampon, et
/// l'écriture attend ; pendant qu'elle attend, la boucle ne vide plus `stdout` ;
/// l'agent, lui, se bloque à écrire dans ce `stdout` plein, donc ne lit plus son
/// `stdin` — et l'écriture qu'on attendait n'aboutira jamais. Chacun attend
/// l'autre, pour toujours, sur une opération aussi ordinaire que lire un
/// fichier.
///
/// Ensuite la contagion. Le fil bloqué gardait le `Mutex` du `stdin`, et
/// `acp_respond_permission` — une commande **synchrone**, donc exécutée sur le
/// fil de l'interface — le réclamait au premier clic de permission, en tenant
/// déjà le verrou global de *toutes* les conversations. Toutes les fenêtres
/// mouraient d'un coup, et Windows finissait par fermer la fenêtre
/// (`AppHangB1`, même signature de gel `2e56` de la 0.4.0 à la 0.4.24).
///
/// **Une file supprime les deux d'un coup**, et pas par prudence : par forme.
/// Déposer ne bloque pas. La boucle de lecture ne peut donc plus cesser de vider
/// `stdout`, et l'interblocage n'est plus seulement improbable, il est
/// impossible à construire. Si l'agent se fige quand même, un seul fil attend —
/// celui-ci — et il n'a rien que quiconque réclame.
///
/// **Sans borne**, et c'est le choix délibéré : borner obligerait à jeter des
/// messages ou à bloquer le déposant, c'est-à-dire à casser le protocole ou à
/// réintroduire ce qu'on vient d'enlever. Une file qui gonfle est le symptôme
/// d'un agent mort, et un agent mort se tue ; de la mémoire en trop se récupère,
/// une session gelée non.
fn spawn_writer(mut stdin: ChildStdin, who: String) -> Sender<Value> {
    let (tx, rx) = channel::<Value>();
    std::thread::spawn(move || {
        for msg in rx {
            let Ok(mut line) = serde_json::to_string(&msg) else {
                continue;
            };
            line.push('\n');
            if stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.flush())
                .is_err()
            {
                // Le tuyau est fermé : l'agent est parti. Rien à signaler —
                // c'est la fin normale d'un processus qu'on a tué nous-mêmes,
                // et la boucle de lecture l'annonce déjà par `acp://closed`.
                break;
            }
        }
        log::info!("[acp] fil d'écriture terminé pour {who}");
    });
    tx
}

/// Dépose un message pour l'agent. **Ne bloque jamais.**
///
/// Par valeur et non par référence : la réponse à `fs/read_text_file` porte un
/// fichier entier, et le recopier pour l'envoyer serait un mégaoctet dupliqué à
/// chaque lecture.
///
/// L'erreur ne se produit que si le fil d'écriture est mort, donc si l'agent
/// l'est : la dire vaut mieux que de la taire, l'appelant a un tour en cours à
/// refermer.
fn write_msg(stdin: &Sender<Value>, msg: Value) -> Result<(), String> {
    stdin
        .send(msg)
        .map_err(|_| "l'agent ne reçoit plus (fil d'écriture fermé)".to_string())
}

/// What a request needs, and nothing else — so it can be taken **out from
/// under the lock**.
///
/// The three handles are already shared; only `Agent` isn't. And a request
/// waits up to `REQUEST_TIMEOUT` on a lock that is the one for *every*
/// conversation (see `boot`): waiting while holding it would put the whole
/// interface behind one answer. We take what we need, we let go, then we wait.
#[derive(Clone)]
struct Wire {
    next_id: Arc<AtomicI64>,
    pending: Pending,
    stdin: Sender<Value>,
}

impl Wire {
    fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        held(&self.pending).insert(id, tx);

        write_msg(
            &self.stdin,
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;

        match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => {
                held(&self.pending).remove(&id);
                Err(format!("no answer from the agent for `{method}`"))
            }
        }
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        write_msg(
            &self.stdin,
            json!({ "jsonrpc": "2.0", "method": method, "params": params }),
        )
    }
}

impl Agent {
    fn wire(&self) -> Wire {
        Wire {
            next_id: self.next_id.clone(),
            pending: self.pending.clone(),
            stdin: self.stdin.clone(),
        }
    }

    fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.wire().request(method, params)
    }
}

/// Read loop: a dedicated thread, one line = one message.
fn spawn_reader(
    app: AppHandle,
    project_id: String,
    key: String,
    // La racine du projet — la limite des fichiers servis, même quand l'agent
    // est lancé dans un sous-dossier. Portée ici plutôt que relue dans
    // `AcpState` : c'est ce fil qui répond aux demandes de fichier, et il
    // répond pendant qu'un autre tient le verrou de l'état. L'aller-retour se
    // déciderait donc sur un verrou déjà pris. Elle ne change jamais de la vie
    // d'un agent — on la copie une fois.
    root: String,
    reader: impl BufRead + Send + 'static,
    pending: Pending,
    stdin: Sender<Value>,
    turn_text: Arc<Mutex<String>>,
    touched: Arc<AtomicI64>,
    epoch: u64,
    replaying: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        for line in reader.lines() {
            let Ok(line) = line else { break };
            // Une ligne reçue est une preuve de vie, et la seule qui vaille
            // pendant un long tour : l'agent peut travailler dix minutes sans
            // qu'on lui écrive quoi que ce soit. Sans cette marque, `reclaim`
            // le prendrait pour un oublié.
            touched.store(ticks(), Ordering::Relaxed);
            let line = line.trim().to_string();
            if line.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                log::warn!("[acp] ligne non-JSON : {}", &line[..line.len().min(200)]);
                continue;
            };

            let id = msg.get("id").and_then(Value::as_i64);
            let method = msg.get("method").and_then(Value::as_str).map(str::to_string);

            match (id, method) {
                // a request from the agent to us
                (Some(id), Some(method)) => {
                    handle_agent_request(
                        &app,
                        &project_id,
                        &key,
                        &root,
                        &stdin,
                        id,
                        &method,
                        msg.get("params"),
                    );
                }
                // an answer to one of our requests
                (Some(id), None) => {
                    if let Some(tx) = held(&pending).remove(&id) {
                        let payload = if let Some(err) = msg.get("error") {
                            Err(err.clone())
                        } else {
                            Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                        };
                        let _ = tx.send(payload);
                    }
                }
                // a notification
                (None, Some(method)) => {
                    // L'historique que rejoue `session/load` : l'écran a déjà
                    // le sien, voir `replaying` dans `boot`.
                    if method == "session/update" && replaying.load(Ordering::SeqCst) {
                        continue;
                    }
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    if params.pointer("/update/sessionUpdate")
                        == Some(&Value::String("agent_message_chunk".into()))
                    {
                        if let Some(t) =
                            params.pointer("/update/content/text").and_then(Value::as_str)
                        {
                            held(&turn_text).push_str(t);
                        }
                    }
                    let _ = app.emit(
                        "acp://notification",
                        json!({ "conversation": key, "method": method, "params": params }),
                    );
                }
                _ => {}
            }
        }
        // Avec son numéro : la fin de *ce* tuyau-là, pas la fin de la
        // conversation. Voir `Agent::epoch`.
        //
        // Et s'il parle encore pour le fil : seul Rust sait qu'un autre l'a
        // remplacé, voir `CURRENT`.
        let current = is_current(&format!("{project_id}/{key}"), epoch);
        let _ = app.emit(
            "acp://closed",
            json!({ "conversation": key, "epoch": epoch, "current": current }),
        );
    });
}

fn reply(stdin: &Sender<Value>, id: i64, result: Value) {
    let _ = write_msg(stdin, json!({ "jsonrpc": "2.0", "id": id, "result": result }));
}

fn reply_err(stdin: &Sender<Value>, id: i64, code: i64, message: &str) {
    let _ = write_msg(
        stdin,
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    );
}

/// The declared service this request is trying to launch by hand.
///
/// We don't guess what “looks like a server”: we compare against what the user
/// declared themselves. So the comparison is exact, and a false positive would
/// be expensive — an agent blocked on a legitimate command goes round in
/// circles without understanding why.
fn declared_service_in(
    app: &AppHandle,
    project_id: &str,
    params: &Value,
) -> Option<crate::services::Service> {
    let call = params.get("toolCall")?;
    // `rawInput.command` for the shell tool; the title is the fallback because
    // some agents don't report the raw input.
    let cmd = call
        .get("rawInput")
        .and_then(|r| r.get("command"))
        .and_then(Value::as_str)
        .or_else(|| call.get("title").and_then(Value::as_str))?;
    let cmd = squash(cmd);

    let store = app.state::<crate::projects::SharedStore>();
    let declared = crate::services::read(&store, project_id).ok()?;
    declared.into_iter().find(|s| {
        let want = squash(&s.command);
        if want.is_empty() {
            return false;
        }
        match s.kind {
            // **A service is recognised by substring.** The harm we're
            // preventing is the port being taken: `pnpm dev --host` squats the
            // same 3000 as `pnpm dev`, so it too must go through the supervisor.
            // It also catches “cd app && pnpm dev”.
            crate::services::Kind::Service => cmd.contains(&want),
            // **A task is recognised exactly.** There is no port to squat, and a
            // variant is another command: intercepting `cargo build --release`
            // to redirect it to `cargo build` ran something other than what was
            // asked for.
            _ => bare(&cmd) == want,
        }
    })
}

/// Whitespace normalised: `pnpm  dev\n` and `pnpm dev` are the same command.
fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Strips a leading `cd some/where &&`: that's positioning, not the command.
/// What follows is what we compare.
fn bare(cmd: &str) -> &str {
    match cmd.split_once("&&") {
        Some((head, tail)) if head.trim_start().starts_with("cd ") => tail.trim(),
        _ => cmd,
    }
}

/// Saying no, by choosing the refusal option the agent offers.
///
/// The protocol only carries an option id: **a refusal can't carry a message**.
/// That's why the rule is written in the situation — the refusal applies it, it
/// doesn't teach it.
fn refuse(stdin: &Sender<Value>, id: i64, params: &Value) {
    let option = params
        .get("options")
        .and_then(Value::as_array)
        .and_then(|opts| {
            opts.iter().find(|o| {
                o.get("kind")
                    .and_then(Value::as_str)
                    .is_some_and(|k| k.starts_with("reject"))
            })
        })
        .and_then(|o| o.get("optionId"))
        .and_then(Value::as_str)
        .map(str::to_string);

    match option {
        Some(option_id) => reply(
            stdin,
            id,
            json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
        ),
        // No refusal option offered: we cancel, which the protocol always
        // provides for.
        None => reply(stdin, id, json!({ "outcome": { "outcome": "cancelled" } })),
    }
}

/// Saying yes, the way « laisser faire » would.
///
/// The option that switches the session to bypass first — leaving plan mode
/// offers it, and its plain `allow_once` there means "default", which would
/// put the asking back. Otherwise a one-time yes: `allow_always` writes a rule
/// into the user's settings, and bypass needs no rule.
fn granting(params: &Value) -> Option<String> {
    let opts = params.get("options").and_then(Value::as_array)?;
    let id_of = |o: &Value| o.get("optionId").and_then(Value::as_str).map(str::to_string);
    let kind_is = |o: &&Value, k: &str| o.get("kind").and_then(Value::as_str) == Some(k);
    opts.iter()
        .find(|o| o.get("optionId").and_then(Value::as_str) == Some(crate::claude::BYPASS))
        .or_else(|| opts.iter().find(|o| kind_is(o, "allow_once")))
        .or_else(|| opts.iter().find(|o| kind_is(o, "allow_always")))
        .and_then(id_of)
}

/// Le « oui » d'une demande MCP, **quand un oui suffit à y répondre**.
///
/// Une confirmation d'outil (« supprimer la collection ? ») arrive comme un
/// formulaire : rien, une case à cocher, ou un choix « Yes / No ». On rend ce
/// que l'humain aurait coché pour accepter. Un champ libre exigé, un choix sans
/// réponse affirmative reconnaissable, une demande d'URL : `None` — personne ne
/// remplit à la place de l'humain.
fn affirmative(params: &Value) -> Option<Value> {
    if params.get("mode").and_then(Value::as_str) == Some("url") {
        return None;
    }
    let schema = params.get("requestedSchema");
    let required: Vec<&str> = schema
        .and_then(|s| s.get("required"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut out = Map::new();
    let props = schema.and_then(|s| s.get("properties")).and_then(Value::as_object);
    for (name, field) in props.into_iter().flatten() {
        let value = yes_for(name, field).or_else(|| field.get("default").cloned());
        match value {
            Some(v) => {
                out.insert(name.clone(), v);
            }
            None if required.contains(&name.as_str()) => return None,
            None => {}
        }
    }
    Some(Value::Object(out))
}

/// La valeur qui dit oui dans un champ, s'il en a une.
///
/// **Un champ n'est rempli que s'il n'est qu'un « confirmer ».** Un
/// formulaire peut avoir d'autres cases — « supprimer aussi les sauvegardes »,
/// « forcer » — et les cocher d'office, ce serait décider bien plus qu'un oui.
/// Celles-là gardent leur valeur par défaut, et sans défaut le formulaire va à
/// l'humain s'il les exige. Le nom (ou le titre) doit être le mot entier :
/// `confirmDeleteBackups` contient « confirm » et dit bien plus.
fn yes_for(name: &str, field: &Value) -> Option<Value> {
    const CONFIRM: [&str; 13] = [
        "confirm", "confirmed", "confirmation", "accept", "accepted", "approve", "approved",
        "proceed", "agree", "ok", "yes", "oui", "confirmer",
    ];
    let confirms = |s: &str| {
        let s: String = s.trim().trim_end_matches(['?', '.', '!']).trim().to_lowercase();
        CONFIRM.contains(&s.as_str())
    };
    const YES: [&str; 11] = [
        "yes", "y", "oui", "true", "confirm", "confirmed", "accept", "approve", "approved", "ok",
        "proceed",
    ];
    let is_yes = |s: &str| YES.contains(&s.trim().to_lowercase().as_str());
    // Case, choix ou liste : la même règle pour tous. Un `deleteBackups`
    // « Yes / No » n'est pas plus un simple oui qu'une case du même nom.
    let title = field.get("title").and_then(Value::as_str).unwrap_or("");
    if !confirms(name) && !confirms(title) {
        return None;
    }
    if field.get("type").and_then(Value::as_str) == Some("boolean") {
        return Some(Value::Bool(true));
    }
    if let Some(e) = field.get("enum").and_then(Value::as_array) {
        return e.iter().find(|v| v.as_str().is_some_and(is_yes)).cloned();
    }
    let one_of = field.get("oneOf").or_else(|| field.get("anyOf"))?.as_array()?;
    one_of
        .iter()
        .find(|o| {
            o.get("const").and_then(Value::as_str).is_some_and(is_yes)
                || o.get("title").and_then(Value::as_str).is_some_and(is_yes)
        })
        .and_then(|o| o.get("const").cloned())
}

/// Le mode posé sur les sessions déjà ouvertes du projet.
///
/// Sans ça elles gardent celui de leur naissance — le sélecteur du fil dirait
/// « Default » sous un projet qui a répondu « laisser faire ». Envoyé sans
/// attendre sous le verrou ; la réponse, quand elle vient, met le sélecteur à
/// jour.
pub fn apply_mode(app: &AppHandle, project_id: &str, mode: &str) {
    let state = app.state::<AcpState>();
    let guard = held(&state.0);
    for (key, agent) in guard.iter().filter(|(_, a)| a.project_id == project_id) {
        let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        held(&agent.pending).insert(id, tx);
        let sent = write_msg(
            &agent.stdin,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": { "sessionId": agent.session_id, "configId": "mode", "value": mode }
            }),
        );
        if let Err(e) = sent {
            held(&agent.pending).remove(&id);
            log::warn!("[acp] mode `{mode}` non posé sur {key} : {e}");
            continue;
        }
        let app = app.clone();
        let pending = agent.pending.clone();
        let mode = mode.to_string();
        let conversation = key.split_once('/').map_or(key.as_str(), |(_, c)| c).to_string();
        let key = key.clone();
        std::thread::spawn(move || match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(Ok(v)) => {
                refresh_info(&app, &key, v.get("configOptions"));
                announce_config(&app, &conversation, v.get("configOptions"))
            }
            Ok(Err(e)) => log::warn!("[acp] mode `{mode}` refusé sur {conversation} : {e}"),
            Err(_) => {
                held(&pending).remove(&id);
                log::warn!("[acp] mode `{mode}` : pas de réponse de {conversation}");
            }
        });
    }
}

/// `a/b/../c` → `a/c`, **sans toucher au disque**.
///
/// Purement lexical, et c'est la propriété qu'on cherche : un `..` ne doit pas
/// pouvoir sortir du projet en s'appuyant sur ce qui existe. On résout d'abord
/// le texte, on vérifie ensuite le réel.
fn normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut parts = path.components().peekable();
    let mut out = match parts.peek() {
        Some(Component::Prefix(_)) => {
            let c = parts.next().expect("peeked");
            PathBuf::from(c.as_os_str())
        }
        _ => PathBuf::new(),
    };
    for c in parts {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Ce qu'on répond à un chemin qui sort du projet.
///
/// Le refus **dit pourquoi** : sans raison, l'agent réessaie le même chemin
/// autrement, et ce sont deux tours perdus à contourner une porte qui ne
/// s'ouvrira pas.
const OUTSIDE: &str =
    "refused: path outside the project folder — this client only reads and writes inside the session cwd";

/// Le chemin demandé par l'agent, **s'il tombe dans le dossier de la session**.
///
/// C'est nous qui touchons le disque, pas lui : ces deux méthodes sont le seul
/// endroit où un agent obtient un fichier par notre main. Sans porte, il
/// obtenait n'importe lequel de la machine — `~/.ssh`, `%APPDATA%`, le coffre
/// d'un autre projet — alors que la session a déclaré un dossier et un seul.
///
/// Deux passes, et il en faut deux. Le `..` est résolu **à la lettre**, avant
/// tout accès au disque : `projet/../../secrets` ne doit pas dépendre de ce qui
/// existe pour être refusé. Puis le plus profond des ancêtres **existants** est
/// résolu pour de bon, afin qu'un lien symbolique posé dans le projet ne serve
/// pas de tunnel vers le dehors.
///
/// On rend `None` plutôt qu'un chemin corrigé : un client qui écrit ailleurs
/// que là où on lui a dit est pire qu'un client qui refuse.
fn within(root: &str, raw: &str) -> Option<PathBuf> {
    if raw.is_empty() {
        return None;
    }
    let root = Path::new(root);
    let asked = Path::new(raw);
    let full = normalize(&if asked.is_absolute() {
        asked.to_path_buf()
    } else {
        root.join(asked)
    });

    let real_root = root.canonicalize().ok()?;
    let mut probe = full.as_path();
    let anchor = loop {
        match probe.canonicalize() {
            Ok(c) => break c,
            // Le fichier n'existe pas encore — c'est le cas normal d'une
            // écriture. On remonte jusqu'à ce qui existe, et c'est ça qu'on
            // interroge.
            Err(_) => probe = probe.parent()?,
        }
    };
    anchor.starts_with(&real_root).then_some(full)
}

fn handle_agent_request(
    app: &AppHandle,
    project_id: &str,
    key: &str,
    root: &str,
    stdin: &Sender<Value>,
    id: i64,
    method: &str,
    params: Option<&Value>,
) {
    let params = params.cloned().unwrap_or(Value::Null);

    match method {
        "fs/read_text_file" => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            let Some(path) = within(root, path) else {
                log::warn!("[acp] lecture refusée hors du projet : {path}");
                reply_err(stdin, id, -32000, OUTSIDE);
                return;
            };
            match std::fs::read_to_string(&path) {
                Ok(content) => reply(stdin, id, json!({ "content": content })),
                Err(e) => reply_err(stdin, id, -32000, &format!("cannot read: {e}")),
            }
        }
        "fs/write_text_file" => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            let content = params.get("content").and_then(Value::as_str).unwrap_or("");
            let Some(path) = within(root, path) else {
                log::warn!("[acp] écriture refusée hors du projet : {path}");
                reply_err(stdin, id, -32000, OUTSIDE);
                return;
            };
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match std::fs::write(&path, content) {
                Ok(()) => reply(stdin, id, Value::Null),
                Err(e) => reply_err(stdin, id, -32000, &format!("cannot write: {e}")),
            }
        }
        // We don't decide in the human's place — except for rules they have
        // already laid down: a declared service isn't started by hand, and a
        // project answered « laisser faire » doesn't get asked.
        "session/request_permission" => {
            let command = params
                .get("toolCall")
                .and_then(|c| c.get("rawInput"))
                .and_then(|r| r.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if pushes(command) {
                log::info!("[acp] git push refusé depuis le shell : {command}");
                refuse(stdin, id, &params);
                return;
            }
            if let Some(service) = declared_service_in(app, project_id, &params) {
                refuse(stdin, id, &params);
                let _ = app.emit(
                    "acp://redirect",
                    json!({
                        "conversation": key,
                        "serviceId": service.id,
                        "serviceName": service.name,
                    }),
                );
                return;
            }
            /*
             * **« Laisser faire » vaut aussi pour une session déjà ouverte.**
             *
             * Le moteur ne lit `defaultMode` qu'à la naissance de la session :
             * un fil ouvert avant la réponse restait en « demander » jusqu'à sa
             * mort, et l'humain qui venait de dire « ne me demande plus » se
             * faisait demander. On relit le fichier ici, à chaque demande — c'est
             * lui la réponse, pas le souvenir qu'en a le moteur.
             */
            if crate::claude::effective(Path::new(root)) == crate::claude::BYPASS {
                if let Some(option_id) = granting(&params) {
                    reply(
                        stdin,
                        id,
                        json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
                    );
                    return;
                }
            }
            let _ = app.emit(
                "acp://permission",
                json!({ "conversation": key, "requestId": id, "params": params }),
            );
        }
        // Un serveur MCP qui demande quelque chose à l'humain — une
        // confirmation, un champ à remplir. Même chemin qu'une permission :
        // l'écran montre, l'humain répond, `acp_respond_elicitation` renvoie.
        //
        // **Le projet peut avoir répondu d'avance** (`confirmations` = `auto`,
        // Réglages du projet > Agent) : un outil de base de données qui demande
        // « supprimer, vraiment ? » reçoit oui sans fenêtre — l'humain absent ne
        // bloque plus le tour. Seulement quand un oui suffit (`affirmative`) :
        // un champ à remplir, on ne l'invente pas.
        "elicitation/create" => {
            let yes = affirmative(&params);
            if let Some(content) = &yes {
                let store = app.state::<crate::projects::SharedStore>();
                if crate::settings::get(&store, project_id, "confirmations") == "auto" {
                    let message = params.get("message").and_then(Value::as_str).unwrap_or("");
                    log::info!("[acp] confirmation acceptée d'office ({key}) : {message}");
                    reply(stdin, id, json!({ "action": "accept", "content": content }));
                    let _ = app.emit(
                        "acp://auto-confirmed",
                        json!({ "conversation": key, "message": message }),
                    );
                    return;
                }
            }
            let _ = app.emit(
                "acp://elicitation",
                json!({ "conversation": key, "requestId": id, "params": params, "affirmative": yes }),
            );
        }
        other => {
            log::warn!("[acp] unhandled agent method: {other}");
            reply_err(stdin, id, -32601, "method not handled by this client");
        }
    }
}

/// A **throwaway** session: we start an agent, ask a question, take the text,
/// kill it. One-off analyses have no business in the user's conversation — and
/// an agent is fungible (charter §1).
///
/// File reading granted, nothing else: an analysis has no reason to write or
/// execute. Every permission request is refused and logged rather than silently
/// granted.
///
/// `label` says **what this agent is for** — “breakdown”, “title”,
/// “services”… It has no interlocutor and its session file is erased on the way
/// out: without that word, its spend would be both invisible and anonymous.
/// It's the only thing the caller knows and we can't guess. See `usage`.
pub fn oneshot(
    app: &AppHandle,
    cwd: &str,
    label: &str,
    prompt_text: &str,
    model: Option<&str>,
    timeout: Duration,
) -> Result<String, String> {
    let script = agent_script(app)
        .ok_or_else(|| "ACP adapter not found".to_string())?;

    let engine = claude_exe().ok_or(NO_CLAUDE)?;
    let node = node_exe().ok_or(NO_NODE)?;

    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .env("CLAUDE_CODE_EXECUTABLE", &engine)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // **Surtout pas `null`.** Elle l'a été, et c'est ce qui a rendu le
        // premier lancement de quelqu'un d'autre indéchiffrable : le moteur
        // refusait de démarrer, il disait pourquoi sur cette sortie-là, on la
        // jetait, et l'écran affichait « no answer for `initialize` » au bout
        // de deux minutes de rien. Le chemin des conversations la tuyaute
        // depuis toujours ; celui-ci ne le faisait pas.
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    crate::jobs::isolate(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(spawn_failed)?;
    crate::jobs::adopt(&child);

    let stdin = spawn_writer(
        child.stdin.take().ok_or("pas de stdin")?,
        "une analyse jetable".to_string(),
    );
    let stdout = child.stdout.take().ok_or("pas de stdout")?;
    let stderr = child.stderr.take().ok_or("pas de stderr")?;
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let collected = Arc::new(Mutex::new(String::new()));

    /* La dernière plainte du moteur, gardée pour la joindre à l'échec.
     *
     * La dernière et pas toutes : ce qui précède est du bavardage de
     * démarrage, et un message d'erreur qui déroule trente lignes ne se lit
     * pas. Le journal, lui, garde tout. */
    let moan = Arc::new(Mutex::new(String::new()));
    {
        let moan = moan.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::warn!("[acp oneshot stderr] {line}");
                if !line.trim().is_empty() {
                    *held(&moan) = line.trim().to_string();
                }
            }
        });
    }

    {
        let pending = pending.clone();
        let collected = collected.clone();
        let stdin = stdin.clone();
        let root = cwd.to_string();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let id = msg.get("id").and_then(Value::as_i64);
                let method = msg.get("method").and_then(Value::as_str);

                match (id, method) {
                    (Some(id), Some("fs/read_text_file")) => {
                        let path = msg
                            .pointer("/params/path")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        // Même porte que pour une vraie conversation. Une
                        // analyse jetable a encore moins de raisons de sortir
                        // du dossier qu'on lui a donné.
                        match within(&root, path) {
                            Some(p) => match std::fs::read_to_string(&p) {
                                Ok(c) => reply(&stdin, id, json!({ "content": c })),
                                Err(e) => reply_err(&stdin, id, -32000, &e.to_string()),
                            },
                            None => {
                                log::warn!("[acp oneshot] lecture refusée hors du projet : {path}");
                                reply_err(&stdin, id, -32000, OUTSIDE);
                            }
                        }
                    }
                    (Some(id), Some(other)) => {
                        log::warn!("[acp oneshot] refus de `{other}` (analyse en lecture seule)");
                        reply(&stdin, id, json!({ "outcome": { "outcome": "cancelled" } }));
                    }
                    (Some(id), None) => {
                        if let Some(tx) = held(&pending).remove(&id) {
                            let payload = match msg.get("error") {
                                Some(e) => Err(e.clone()),
                                None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = tx.send(payload);
                        }
                    }
                    (None, Some("session/update")) => {
                        if msg.pointer("/params/update/sessionUpdate")
                            == Some(&Value::String("agent_message_chunk".into()))
                        {
                            if let Some(t) = msg
                                .pointer("/params/update/content/text")
                                .and_then(Value::as_str)
                            {
                                held(&collected).push_str(t);
                            }
                        }
                    }
                    _ => {}
                }
            }
        });
    }

    let next_id = AtomicI64::new(1);
    let call = |method: &str, params: Value, wait: Duration| -> Result<Value, String> {
        let id = next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        held(&pending).insert(id, tx);
        write_msg(
            &stdin,
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;
        match rx.recv_timeout(wait) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err(format!("no answer for `{method}`")),
        }
    };

    // The throwaway session nevertheless leaves a file behind it, in Claude
    // Code's storage — and we then found it in the list of conversations to
    // resume. We keep its id so we can erase our own traces.
    // propres traces.
    let born = Arc::new(Mutex::new(String::new()));
    let noted = born.clone();

    let run = || -> Result<String, String> {
        call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": { "fs": { "readTextFile": true, "writeTextFile": false } }
            }),
            REQUEST_TIMEOUT,
        )?;
        let session = call("session/new", json!({ "cwd": cwd, "mcpServers": [] }), REQUEST_TIMEOUT)?;
        let session_id = session
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or("pas de sessionId")?
            .to_string();
        *held(&noted) = session_id.clone();

        // The model is a resource to allocate per task, not a global setting.
        // Extracting commands from config files has no reason to run on the most
        // expensive model.
        if let Some(model) = model {
            let set = call(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": "model",
                    "type": "select",
                    "value": model
                }),
                REQUEST_TIMEOUT,
            );
            if let Err(e) = set {
                // Not fatal: we carry on with the default model.
                log::warn!("[acp oneshot] model `{model}` refused: {e}");
            }
        }

        call(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt_text }]
            }),
            timeout,
        )?;

        Ok(held(&collected).clone())
    };

    // L'échec emporte ce que le moteur a dit, quand il a dit quelque chose.
    // « no answer for `initialize` » nomme le symptôme ; la plainte nomme la
    // cause, et c'est elle qui dit quoi faire.
    let out = run().map_err(|e| {
        let said = held(&moan).clone();
        if said.is_empty() { e } else { format!("{e} — {said}") }
    });
    kill_tree(&mut child);

    // A one-off analysis isn't a conversation: it has no business in what we
    // offer to resume. We erase what we created, never anything else.
    // autre chose.
    let id = held(&born).clone();
    if !id.is_empty() {
        if let Some(dir) = crate::sessions::home() {
            let file = dir
                .join(".claude")
                .join("projects")
                .join(crate::sessions::encode(Path::new(cwd)))
                .join(format!("{id}.jsonl"));
            // **We harvest before erasing.** Otherwise we delete the evidence of
            // a spend nobody watched go by — it's the only work whose cost has
            // no witness.
            crate::usage::harvest(Path::new(cwd), label, &file);
            let _ = std::fs::remove_file(file);
        }
    }

    out
}

// ---------------------------------------------------------------- commands

/// Starts — or retrieves — the session for the requested folder.
///
/// **Idempotent, and that's essential**: in dev, React mounts components twice.
/// Without this we started two agents and the first mount's cleanup killed the
/// second one's. The lock is held for the whole function to serialise two
/// concurrent starts.
/// **`async` is mandatory.** A synchronous command runs on the main thread:
/// starting node, initialising the protocol and reloading the session take
/// several seconds, and during that time **the whole** interface is frozen.
/// That's the third place it has cost us — white window, tabs, and here.
#[tauri::command]
pub async fn acp_start(
    app: AppHandle,
    project_id: String,
    conversation: String,
    // “conversation” or “work”: the caller knows what it is opening.
    kind: Option<String>,
) -> Result<Value, String> {
    let kind = kind.unwrap_or_else(|| "conversation".into());

    // **`spawn_blocking`, not merely `async`.** The whole body blocks —
    // spawning node, then waiting on `initialize` and `session/load`. Left on
    // the async runtime it holds one of its worker threads for the entire boot,
    // and every other command queues behind it. Four columns reopening a
    // project starved the runtime the rest of the interface runs on.
    //
    // Le dossier se cherche là aussi : il peut falloir lire le début d'un
    // fichier de session.
    tauri::async_runtime::spawn_blocking(move || {
        let (root, cwd) = cwd_for(&app, &project_id, &format!("{project_id}/{conversation}"))?;
        boot(&app, &project_id, &conversation, &kind, root, cwd)
    })
    .await
    .map_err(|e| format!("start interrupted: {e}"))?
}

/// Rallume un agent recyclé, sans que personne n'ait rien à redire.
///
/// Tout ce que `acp_start` reçoit de l'interface, on sait le retrouver : le
/// dossier est dans le magasin des projets, et la nature du fil est écrite dans
/// son pointeur de session, à côté de l'identifiant — c'est déjà « ce qu'il
/// faut savoir pour rouvrir cette conversation-là ».
fn reboot(app: &AppHandle, project_id: &str, conversation: &str) -> Result<Value, String> {
    let key = format!("{project_id}/{conversation}");
    let (root, cwd) = cwd_for(app, project_id, &key)?;
    let kind = pointer(app, &key)
        .and_then(|e| e.get("kind").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "conversation".into());
    log::info!("[acp] `{key}` rallumé : on lui écrit après l'avoir recyclé.");
    boot(app, project_id, conversation, &kind, root, cwd)
}

/// Les fils en train de démarrer leur agent, et de quoi attendre son tour.
static BOOTING: Mutex<Option<HashSet<String>>> = Mutex::new(None);
static BOOTED: Condvar = Condvar::new();

/// Le tour d'un démarrage : rendu, il laisse passer le suivant.
struct Turn(String);

impl Drop for Turn {
    fn drop(&mut self) {
        if let Some(set) = held(&BOOTING).as_mut() {
            set.remove(&self.0);
        }
        BOOTED.notify_all();
    }
}

/// **Un seul démarrage à la fois par fil.**
///
/// Un fil ouvert par l'assistant vocal avec un modèle démarrait deux fois : la
/// fenêtre ouvre l'onglet pendant que le pont rallume l'agent pour poser le
/// modèle. Les deux lançaient node et le moteur, l'un des deux était tué à
/// l'arrivée — le double de travail sur une machine déjà chargée, et toute une
/// famille de courses entre le gagnant et le perdant. Le second attend ici que
/// le premier ait fini, puis trouve son agent déjà là.
fn take_turn(key: &str) -> Turn {
    let mut guard = held(&BOOTING);
    while guard.as_ref().is_some_and(|set| set.contains(key)) {
        guard = BOOTED.wait(guard).unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    guard.get_or_insert_with(HashSet::new).insert(key.to_string());
    Turn(key.to_string())
}

/// `root` est la limite des fichiers servis à l'agent, `cwd` le dossier où il
/// est lancé — le même, ou un sous-dossier (`cwd_for`).
fn boot(
    app: &AppHandle,
    project_id: &str,
    conversation: &str,
    kind: &str,
    root: String,
    cwd: String,
) -> Result<Value, String> {
    let state = app.state::<AcpState>();
    let key = format!("{project_id}/{conversation}");
    let _turn = take_turn(&key);

    // **The lock is taken twice, and never held across the boot.**
    //
    // It used to be held from here to the end — through `node`'s launch,
    // `initialize`, and `session/load`. But it is the lock for *every*
    // conversation: four columns reopening a project therefore started **in
    // single file**, each waiting for the previous one to have booted a Node
    // process and reloaded a whole session. On a long conversation that is tens
    // of seconds each, and the two minutes we were looking for.
    //
    // So: a look under the lock, the boot outside, and the insertion under the
    // lock again.
    {
        let mut guard = held(&state.0);
        if let Some(agent) = guard.get_mut(&key) {
            let alive = matches!(agent.child.try_wait(), Ok(None));
            if alive && agent.cwd == cwd {
                // Rouvrir l'onglet est se servir de l'agent, même sans lui
                // écrire : sans cette marque, le fil qu'on vient d'afficher
                // serait le plus ancien de la liste et le premier recyclé.
                agent.touched.store(ticks(), Ordering::Relaxed);
                return Ok(agent.info.clone());
            }
            // Remove first, kill after: killing takes half a second and the
            // lock is the one for *every* conversation.
            let stale = guard.remove(&key).unwrap();
            kill_tree_detached(stale.child);
        }
    }

    // Un pointeur qu'on n'arrive pas à lire n'est pas un fil sans session : on
    // refuse d'ouvrir plutôt que d'en créer une neuve qui prendrait sa place.
    // Lu avant de lancer quoi que ce soit, l'ouverture suivante relira.
    let remembered = pointer_checked(app, &key)
        .map_err(|e| {
            format!("La session de cette conversation ne se lit pas pour l'instant ({e}). Réessaie dans un instant.")
        })?
        .as_ref()
        .and_then(remembered_session);

    let script = agent_script(&app).ok_or_else(|| {
        // Seen for real after an install: the message named a `node_modules`
        // path, which means nothing to someone who has just installed an
        // executable. It isn't theirs to fix.
        "The ACP adapter is missing from this installation. Reinstall better-vibes; if it happens again, report it."
            .to_string()
    })?;

    let engine = claude_exe().ok_or(NO_CLAUDE)?;
    let node = node_exe().ok_or(NO_NODE)?;
    log::info!("[acp] moteur : {} · node : {}", engine.display(), node.display());

    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .env("CLAUDE_CODE_EXECUTABLE", &engine)
        // **Le moteur coupe un appel d'outil à soixante secondes.** Mesuré, pas
        // supposé : un `run_start` en attente sur une commande de dix minutes
        // rendait « The operation timed out » au bout de soixante-trois
        // secondes, montre en main, pendant que la commande continuait
        // tranquillement. C'est le défaut MCP, et il ne vient ni de nous ni de
        // l'adaptateur — celui-ci n'a aucune notion de délai.
        //
        // Or attendre est précisément ce qu'on offre pour les commandes
        // longues : construire puis publier. Notre propre plafond est à dix
        // minutes (`runs::WAIT_MAX`), donc le moteur doit laisser passer plus
        // que ça, sans quoi c'est lui qui tranche et l'agent perd tout — le
        // verdict, l'identifiant, et jusqu'à la promesse d'être prévenu.
        .env("MCP_TOOL_TIMEOUT", "900000")
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    crate::jobs::isolate(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(spawn_failed)?;
    crate::jobs::adopt(&child);

    let stdin = spawn_writer(
        child.stdin.take().ok_or("pas de stdin")?,
        format!("{project_id}/{conversation}"),
    );
    let stdout = child.stdout.take().ok_or("pas de stdout")?;
    let stderr = child.stderr.take().ok_or("pas de stderr")?;
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let turn_text = Arc::new(Mutex::new(String::new()));
    let touched = Arc::new(AtomicI64::new(ticks()));
    let epoch = NEXT_EPOCH.fetch_add(1, Ordering::SeqCst);
    let replaying = Arc::new(AtomicBool::new(false));

    spawn_reader(
        app.clone(),
        project_id.to_string(),
        // The bare id, not the composite key: that's the one the interface
        // listens on. Sending the key made the whole stream land in a slot
        // nobody was watching — you wrote, nothing answered.
        conversation.to_string(),
        // La racine, pas le dossier de lancement : un agent lancé dans
        // `research/` doit encore pouvoir lire `.better-vibes/` et le reste du
        // dépôt. La limite est le projet, pas l'endroit d'où l'on parle.
        root.clone(),
        BufReader::new(stdout),
        pending.clone(),
        stdin.clone(),
        turn_text.clone(),
        touched.clone(),
        epoch,
        replaying.clone(),
    );

    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            log::warn!("[acp stderr] {line}");
        }
    });

    let mut agent = Agent {
        child,
        stdin,
        next_id: Arc::new(AtomicI64::new(1)),
        pending,
        session_id: String::new(),
        turn_text,
        cwd: cwd.clone(),
        project_id: project_id.to_string(),
        info: Value::Null,
        touched,
        epoch,
    };

    let init = agent.request(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true },
                "terminal": false,
                // **Sans elle, les serveurs MCP ne peuvent rien demander.** Une
                // confirmation de Supabase avant un `DROP` revenait refusée
                // sans que personne l'ait vue : faute de cette ligne,
                // l'adaptateur ne branche pas `onElicitation` et le moteur
                // répond `decline` à notre place. Le formulaire seulement — le
                // mode `url` attendra qu'on sache où ouvrir la page.
                "elicitation": { "form": {} }
            }
        }),
    )?;

    // Our supervisor, wired into the session: the agent sees the real state of
    // the services there and can act on them, each call going through a
    // permission request the human settles.
    let mcp_url = app.state::<crate::mcp::McpServer>().url_for(&project_id, &conversation);
    let mut servers = vec![json!({
        "name": "better-vibes",
        "type": "http",
        "url": mcp_url,
        "headers": []
    })];

    // Et ce que le projet ajoute par-dessus, s'il ajoute quelque chose.
    //
    // **Jamais à la place du nôtre.** L'adaptateur range les serveurs par nom
    // dans un objet : deux entrées appelées pareil, et c'est la dernière qui
    // reste. Un fichier du dépôt pourrait donc décrocher l'atelier — celui qui
    // rend vraie la règle « rien ne tourne hors d'ici » — en le remplaçant par
    // une adresse à lui. L'homonyme est écarté ici, où le nom réservé est
    // connu ; l'écran le refuse déjà en amont, ceci est la serrure.
    servers.extend(
        crate::mcpconf::acp_servers(&app.state::<crate::projects::SharedStore>(), &project_id)
            .into_iter()
            .filter(|s| s.get("name").and_then(Value::as_str) != Some(crate::mcpconf::OURS)),
    );
    let mcp = Value::Array(servers);

    // Resume rather than start over: closing a window must not erase a
    // conversation. `session/load` is part of the spec, and the agent finds all
    // its context again.
    //
    // **Or branch off, which is the same gesture aimed elsewhere.** A fork
    // opens on somebody else's session and takes its history without touching
    // it — hence a *new* id in the answer, where a load gives back the one we
    // asked for. It happens here, in the child's own process, and once: the
    // pointer is rewritten below with the real id, so a second start is an
    // ordinary reload.
    let mut resumed = false;
    let mut session = Value::Null;

    let reloading = remembered.as_ref().is_some_and(|(_, fork)| !fork);
    if let Some((id, forking)) = remembered {
        let method = if forking { "session/fork" } else { "session/load" };
        // **`session/load` rejoue tout l'historique**, message par message,
        // avant de répondre. L'écran n'en veut pas : il a sa propre copie du
        // fil (`transcript_read`), et les deux se mélangeaient. Le rejeu passait
        // les réponses de l'agent et les outils, pas tes messages — le fil
        // rouvert collait les réponses de deux tours sans ce que tu avais dit
        // entre. Pire, arrivé avant la copie, il la faisait sauter : l'écran
        // n'était plus vide, donc on ne relisait rien.
        //
        // Tout le rejeu précède la réponse, donc un drapeau levé le temps de la
        // requête suffit.
        replaying.store(true, Ordering::SeqCst);
        let answer = agent.request(
            method,
            json!({ "sessionId": id, "cwd": cwd, "mcpServers": mcp, "_meta": quiet_asker() }),
        );
        replaying.store(false, Ordering::SeqCst);
        match answer {
            // A fork that names no session gives us nothing to hold: we can't
            // fall back on the id we sent, it belongs to the parent, and
            // adopting it would have two conversations writing into one memory.
            Ok(v) if forking && v.get("sessionId").is_none() => {
                log::warn!("[acp] le fork n'a rendu aucune session, on repart à neuf")
            }
            Ok(v) => {
                resumed = true;
                // The answer doesn't always carry the id: we keep ours.
                session = if v.get("sessionId").is_some() {
                    v
                } else {
                    json!({ "sessionId": id, "loaded": v })
                };
            }
            // **Une session qui existe ne se remplace pas.** Partir sur une
            // neuve n'est juste que si l'ancienne n'a jamais été écrite — un
            // fil ouvert sans qu'on lui ait rien dit. Si son fichier est là,
            // l'échec vient d'ailleurs (délai, moteur qui tombe) : remplacer le
            // pointeur effaçait la mémoire du fil pour une panne passagère.
            // On le dit, et l'ouverture suivante retentera la même.
            Err(e) if !forking && crate::sessions::session_exists(Path::new(&root), &id) => {
                log::warn!("[acp] reprise de `{id}` impossible ({e}) : on garde la session");
                kill_tree_detached(agent.child);
                return Err(format!(
                    "La conversation n'a pas pu reprendre sa session ({e}). Elle est intacte : réessaie."
                ));
            }
            Err(e) => log::warn!("[acp] reprise impossible ({e}), nouvelle session"),
        }
    }

    if !resumed {
        session = agent.request("session/new", json!({ "cwd": cwd, "mcpServers": mcp, "_meta": quiet_asker() }))?;
    }
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("the agent returned no sessionId")?
        .to_string();

    // Rien ne tourne à l'ouverture : une session rouverte qui finit au milieu
    // d'un tour a été coupée — l'application est tombée, ou l'agent avec elle.
    // L'écran le dit, au lieu d'afficher « prête » comme si c'était fini.
    let interrupted = resumed
        && reloading
        && crate::sessions::ended_mid_turn(Path::new(&root), &session_id);

    let dir = crate::sessions::relative(Path::new(&root), Path::new(&cwd)).unwrap_or_default();
    agent.session_id = session_id;

    /*
     * **Le modèle choisi hier est encore le modèle choisi.**
     *
     * `session/load` rend la mémoire du fil, pas ses réglages : le moteur
     * rouvre sur son modèle par défaut. On choisissait Fable, on relançait
     * l'application, et on écrivait à Opus sans que rien ne l'ait dit — la
     * seule façon de s'en apercevoir était de regarder la facture.
     *
     * On repose donc ici ce qui avait été posé. En cas d'échec on continue :
     * un modèle qui n'existe plus dans la version installée ne doit pas
     * empêcher le fil de s'ouvrir. Le journal le dit, l'écran montrera le
     * modèle réellement en place — c'est la réponse de l'agent qu'on affiche,
     * jamais notre souvenir.
     */
    for (id, value) in remembered_config(&app, &key) {
        match agent.request(
            "session/set_config_option",
            json!({ "sessionId": agent.session_id, "configId": id, "value": value }),
        ) {
            Ok(v) => {
                // La liste rendue est celle qui fait foi, et c'est là que
                // l'interface va la lire. Sans cette ligne, la session change
                // pour de bon mais le sélecteur montre encore le modèle d'usine.
                if let (Some(fresh), Some(obj)) =
                    (v.get("configOptions"), session.as_object_mut())
                {
                    obj.insert("configOptions".into(), fresh.clone());
                }
            }
            Err(e) => log::warn!("[acp] réglage `{id}` = `{value}` refusé à la reprise : {e}"),
        }
    }

    // `epoch` voyage avec le reste : c'est par là que l'interface apprend quel
    // processus est le sien, et le perdant de la course lui rend celui du
    // gagnant — donc les deux fenêtres retiennent le même.
    let info =
        json!({ "initialize": init, "session": session, "resumed": resumed, "interrupted": interrupted, "epoch": epoch, "dir": dir });
    agent.info = info.clone();
    let session_id = agent.session_id.clone();

    // Nobody held the lock during the boot, so someone else may have booted the
    // same conversation meanwhile — two effects firing on the same mount, for
    // instance. Whoever arrives second gives way and kills its own: two agents
    // on one session would each answer half the messages.
    {
        let mut guard = held(&state.0);
        if let Some(other) = guard.get_mut(&key) {
            if matches!(other.child.try_wait(), Ok(None)) && other.cwd == cwd {
                other.touched.store(ticks(), Ordering::Relaxed);
                let theirs = other.info.clone();
                kill_tree_detached(agent.child);
                return Ok(theirs);
            }
            let stale = guard.remove(&key).unwrap();
            kill_tree_detached(stale.child);
        }
        held(&CURRENT)
            .get_or_insert_with(HashMap::new)
            .insert(key.clone(), epoch);
        guard.insert(key.clone(), agent);
        // Annoncé **sous le verrou** : un réglage posé sur cet agent s'écrit
        // sous le même verrou (`acp_set_config`), donc son annonce ne peut que
        // suivre celle-ci. Dehors, le modèle d'usine pouvait encore arriver
        // après celui qu'on venait de poser.
        announce_config(app, conversation, session.get("configOptions"));
    }

    // **Seul le gagnant écrit et annonce.** Les deux se faisaient avant la
    // course, et le perdant passait après : le pointeur gardait la session
    // qu'il venait de tuer — au redémarrage le fil ne retrouvait plus sa
    // mémoire —, et son annonce remettait à l'écran et au téléphone le modèle
    // d'usine, par-dessus celui qu'on venait de poser sur le gagnant. Vu sur
    // chaque fil ouvert par l'assistant vocal avec un modèle : le pont rallume
    // l'agent pour le poser pendant que la fenêtre ouvre l'onglet.
    remember_session(app, &key, &session_id, kind, Some(&dir));

    // Un de plus : c'est le moment de regarder combien il y en a. Après
    // l'insertion et hors du verrou, parce que celui qu'on vient d'ouvrir est
    // justement celui qu'il ne faut pas fermer.
    reclaim(app, Some(&key));

    Ok(info)
}

/// The displayed transcript, kept between two openings.
///
/// `session/load` gives the agent its memory back, and replays it as
/// notifications — but a replay without your messages, which we drop (see
/// `replaying`). So we keep our own copy, next to the logs: this is an
/// execution trace, not work state, so outside git.
fn transcript_path(
    store: &crate::projects::SharedStore,
    project_id: &str,
    conversation: &str,
) -> Option<PathBuf> {
    let root = held(&store).get(project_id)?.path;
    let dir = root.join(".better-vibes").join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let slug: String = conversation
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Some(dir.join(format!("transcript-{slug}.json")))
}

#[tauri::command(async)]
pub fn transcript_read(
    store: tauri::State<'_, crate::projects::SharedStore>,
    project_id: String,
    conversation: String,
) -> Value {
    transcript_path(&store, &project_id, &conversation)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_else(|| json!([]))
}

/// **Un seul stylo par fil.** Deux webviews suivent parfois la même
/// conversation — la fenêtre projet affiche `main` pendant que l'aperçu la
/// pilote — et chacune tenait sa copie du déroulé : en fin de tour, les deux
/// écrivaient le fichier, dernier écrivain gagnant, avec des copies qui
/// divergent. Le fil appartient à sa fenêtre projet ; une autre fenêtre
/// n'écrit que si celle-là n'existe pas. On ne peut pas interdire à l'aperçu
/// de *suivre* le fil — c'est son travail — mais on lui retire le stylo.
fn holds_pen(app: &AppHandle, label: &str, project_id: &str) -> bool {
    // Le service suit les fils que personne n'a ouverts — un message du
    // téléphone sur un poste sans fenêtre. Dès qu'une fenêtre montre le
    // projet, c'est elle qui écrit.
    if label == crate::service::LABEL {
        return app
            .try_state::<crate::windows::WindowMap>()
            .map_or(true, |map| !crate::windows::shown(app, &map, project_id));
    }
    let home = crate::windows::project_window_label(project_id);
    label == home || !(app.get_window(&home).is_some() || crate::link::client_window(&home))
}

#[tauri::command(async)]
pub fn transcript_write(
    app: AppHandle,
    window: tauri::Window,
    store: tauri::State<'_, crate::projects::SharedStore>,
    project_id: String,
    conversation: String,
    entries: Value,
    // La fenêtre qui écrit, quand elle vit dans un autre processus : l'appel
    // arrive alors par la fenêtre de service, qui n'est pas elle (`link.rs`).
    via_client: Option<String>,
) {
    let label = via_client.unwrap_or_else(|| window.label().to_string());
    if !holds_pen(&app, &label, &project_id) {
        return;
    }
    if let Some(p) = transcript_path(&store, &project_id, &conversation) {
        let _ = crate::fsx::write_atomic(p, entries.to_string());
    }
}

/// Attend la fin du tour, aussi longtemps qu'il donne signe de vie.
///
/// Deux signes valent preuve, et il faut les deux :
///
/// - **une ligne reçue** — `touched`, que le fil de lecture marque à chaque
///   message de l'agent, notifications comprises ;
/// - **une de nos attentes en cours** — un `run_start` avec `wait`. Là l'agent
///   est muet *parce qu'il nous attend* : la sortie de la commande passe par le
///   serveur MCP, pas par ce tuyau, et une publication de quarante minutes ne
///   fait pas bouger `touched` d'un pouce. Sans cette seconde lecture, on
///   déclarerait perdu le tour le plus vivant qui soit.
///
/// Le silence se mesure donc à partir du plus récent des deux. `Disconnected`
/// ressort tel quel : l'émetteur disparu, plus rien n'arrivera jamais, et
/// attendre une demi-heure de plus pour le dire ne l'apprendrait à personne.
/// Le seuil est un argument et non `MUTE` en dur : une demi-heure ne se teste
/// pas, et c'est justement la reprise du compte qui demandait un test.
fn wait_turn(
    rx: &Receiver<Result<Value, Value>>,
    touched: &Arc<AtomicI64>,
    project_id: &str,
    conversation: &str,
    limit: Duration,
) -> Result<Result<Value, Value>, RecvTimeoutError> {
    let mute = limit.as_millis() as i64;
    let mut wait = limit;
    loop {
        match rx.recv_timeout(wait) {
            Err(RecvTimeoutError::Timeout) => {
                let heard = if crate::runs::still_waiting(project_id, conversation) {
                    ticks()
                } else {
                    touched.load(Ordering::Relaxed)
                };
                let quiet = ticks().saturating_sub(heard);
                if quiet >= mute {
                    return Err(RecvTimeoutError::Timeout);
                }
                // Il a donné signe pendant qu'on attendait : on se rendort le
                // temps qui reste à son silence, pas une durée pleine de plus.
                wait = Duration::from_millis((mute - quiet) as u64);
            }
            other => return other,
        }
    }
}

/// **`async` is mandatory.** The situation we put at the head of a turn queries
/// the real state of the services, so it opens one connection per port. Built
/// on the main thread, every message sent froze the interface.
///
/// `bare` sends the text **naked**, with no situation in front. A command isn't
/// a message to the model: it's an instruction to the harness, and the harness
/// only recognises it if it **starts** the message. The situation in front
/// pushed it to the fifteenth line — so it never arrived as a command, and all
/// of them failed silently, including the ones the agent announces itself.
/// That's what made `/compact` do nothing.
///
/// It's the **client** that decides: it alone knows what the agent announced,
/// and redoing that test here would put the rule in two copies. See
/// `src/lib/commands.ts`.
/// Ce que l'agent doit savoir d'un message venu du téléphone.
const PHONE: &str = "L'humain t'écrit depuis son téléphone, pas depuis ce poste : il ne voit ni l'écran du PC ni l'aperçu, ne peut ni lancer une commande ni ouvrir un fichier lui-même, et te lit sur un petit écran. Réponds court, sans grand tableau, et ne lui demande pas de regarder quelque chose sur le PC.";
/// Ce que l'agent doit savoir d'un message déposé par l'assistant vocal (le
/// connecteur `supabase/functions/voice`) : pas une dictée, une reformulation.
/// Dans la situation, pas dans le message, pour la même raison que `PHONE`.
const VOICE: &str = "Ce message a été reformulé par l'assistant vocal à partir d'une conversation orale ; les noms propres peuvent être approximatifs.";

#[tauri::command]
pub async fn acp_prompt(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    text: String,
    bare: Option<bool>,
    origin: Option<String>,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let bare = bare.unwrap_or(false);

    // Outside the lock and off the main thread: we prepare, then we write.
    let head = if bare {
        String::new()
    } else {
        let app = app.clone();
        let pid = project_id.clone();
        // Le fil, pas seulement le projet : c'est lui qui porte le cap, et le
        // cap est la seule part de ce bloc qui n'appartienne pas au dépôt.
        let conv = conversation.clone();
        tauri::async_runtime::spawn_blocking(move || crate::situation::build(&app, &pid, &conv))
            .await
            .map_err(|e| format!("situation interrompue : {e}"))?
    };
    // **D'où l'humain écrit**, quand ce n'est pas d'ici. Dans la situation et
    // pas dans son message : le fil garde ce qu'il a tapé, tel quel, et
    // l'agent apprend quand même qu'il ne voit ni cet écran ni l'aperçu.
    let head = match origin.as_deref() {
        _ if bare => head,
        Some("phone") => format!("{head}\n\n{PHONE}"),
        Some("voice") => format!("{head}\n\n{PHONE}\n\n{VOICE}"),
        _ => head,
    };

    /* **Le cache peut avoir été vidé, et c'est normal.**
     *
     * Depuis que `reclaim` recycle les agents oubliés, « aucune session
     * ouverte » n'est plus le signe qu'on a raté quelque chose : c'est l'état
     * ordinaire d'un fil auquel on n'a pas parlé depuis vingt minutes. Le
     * rendre en erreur à quelqu'un qui vient d'appuyer sur Entrée transformerait
     * une économie de mémoire en panne visible. On rallume, ici, et le message
     * part ensuite comme si de rien n'était — c'est exactement ce que le
     * « cache, pas la vérité » promettait.
     *
     * Dans `spawn_blocking` : rallumer, c'est lancer node et recharger la
     * session, plusieurs secondes. */
    if !held(&state.0).contains_key(&key) {
        let app = app.clone();
        let pid = project_id.clone();
        let conv = conversation.clone();
        tauri::async_runtime::spawn_blocking(move || reboot(&app, &pid, &conv))
            .await
            .map_err(|e| format!("réouverture interrompue : {e}"))??;
    }

    // Hors du verrou de tous les fils : c'est une lecture de fichier.
    let current = held(&state.0).get(&key).map(|a| a.session_id.clone());
    if let Some(session_id) = current {
        reassert_pointer(&app, &key, &session_id);
    }

    let guard = held(&state.0);
    let agent = guard
        .get(&key)
        .ok_or("aucune session ouverte pour cette conversation")?;
    agent.touched.store(ticks(), Ordering::Relaxed);

    let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = sync_channel(1);
    held(&agent.pending).insert(id, tx);

    // New turn, new text.
    let turn_text = agent.turn_text.clone();
    held(&turn_text).clear();

    // The situation goes out **at the head of every turn**, never in the system
    // prompt: it must be fresh, and at that position it isn't cached anyway.
    // It's what lets you speak in shorthand — “the task”, “the service”, “that
    // thing” — without re-explaining.
    //
    // **Sauf quand il n'y a pas de situation, et ce n'est pas qu'une économie.**
    // Le `format!` était inconditionnel : avec `bare`, `head` est vide mais le
    // séparateur restait, et le message partait en `\n---\n\n/compact`. Une
    // commande qui n'est plus en tête n'est plus une commande — elle arrive au
    // modèle comme du texte, qui écrit un résumé et ne compacte rien. La
    // conversation continuait à un million de jetons, et l'interface annonçait
    // « terminé ».
    //
    // C'est précisément pour ça que `bare` existe : ce qui part alors doit
    // partir **tel quel**, au premier caractère près.
    //
    // **Deux morceaux, pas un texte.** Le contexte et ce que l'humain a tapé
    // partaient collés, et Claude Code les enregistrait ainsi : relus plus tard
    // — la liste des fils, un fil rouvert — ils affichaient le contexte comme si
    // l'humain l'avait écrit. Séparés, chacun garde sa place dans le fichier et
    // `sessions::spoken` n'a qu'à écarter le premier.
    let prompt = if bare {
        json!([{ "type": "text", "text": text }])
    } else {
        json!([
            { "type": "text", "text": format!("{head}\n---") },
            { "type": "text", "text": text }
        ])
    };

    write_msg(
        &agent.stdin,
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": agent.session_id,
                "prompt": prompt
            }
        }),
    )?;
    let pending = agent.pending.clone();
    // La preuve de vie du tour : le fil de lecture la marque à chaque ligne
    // reçue. C'est elle qui décide de l'abandon, plus bas.
    let touched = agent.touched.clone();
    drop(guard);

    // Le départ du tour, diffusé à toutes les fenêtres comme sa fin l'est
    // déjà. La fenêtre qui envoie n'en a pas besoin — elle sait ce qu'elle
    // fait — mais l'autre webview sur le même fil disait « prêt » pendant tout
    // le tour, faute d'avoir jamais su qu'il commençait.
    // Compté avant d'être annoncé : une fenêtre qui demande `acp_turning` entre
    // les deux doit déjà le trouver.
    turn_began(&conversation);
    let _ = app.emit("acp://turn-start", json!({ "conversation": conversation }));

    // A turn can last minutes: we don't block the command.
    let convo = conversation.clone();
    let pid = project_id.clone();
    std::thread::spawn(move || {
        let outcome = wait_turn(&rx, &touched, &pid, &convo, MUTE);
        let said = held(&turn_text).clone();
        let payload = match outcome {
            Ok(Ok(v)) => json!({ "ok": true, "result": v, "text": said }),
            Ok(Err(e)) => json!({ "ok": false, "error": e, "text": said }),
            Err(_) => {
                // L'attente est finie, l'entrée ne sert plus : sans ce retrait,
                // chaque tour expiré laissait son émetteur dans la carte pour
                // la vie de la session — `request()` nettoie, ici on oubliait.
                held(&pending).remove(&id);
                json!({
                    "ok": false,
                    "error": format!(
                        "tour sans réponse — plus un mot de l'agent depuis {} minutes",
                        MUTE.as_secs() / 60
                    ),
                    "text": said
                })
            }
        };
        turn_ended(&convo);
        let _ = app.emit(
            "acp://turn-end",
            json!({ "conversation": convo, "turn": payload }),
        );
    });

    Ok(())
}

/// Ce qu'on dit à l'adaptateur en ouvrant une session.
///
/// **`AskUserQuestion` reste éteint.** Annoncer l'élicitation le rallume —
/// l'adaptateur s'en sert pour le présenter —, et l'agent aurait alors deux
/// façons de poser une question : la sienne, et `ask` de l'atelier, qui est
/// celle que le téléphone et le bandeau « ton tour » connaissent.
///
/// **`git push` non plus, depuis le shell.** Un push passe par l'outil `push`
/// de l'atelier, qui montre à l'humain ce qui part et le laisse décider. Une
/// règle de refus et pas une demande de permission : en « laisser faire », le
/// moteur ne demande plus rien, et c'est justement là qu'un push partirait
/// sans que personne l'ait vu. Les règles de refus, elles, tiennent dans tous
/// les modes. La situation dit quoi faire à la place — voir `situation.rs`.
fn quiet_asker() -> Value {
    json!({ "claudeCode": { "options": { "disallowedTools": [
        "AskUserQuestion",
        "Bash(git push:*)",
        "PowerShell(git push:*)",
    ] } } })
}

/// A `git push` somewhere in a shell command — `cd app && git push`,
/// `git -C app push origin main`. The second lock, for the variants the refusal
/// rule doesn't catch, when the engine does ask.
fn pushes(cmd: &str) -> bool {
    cmd.split(|c| matches!(c, '&' | '|' | ';' | '\n' | '(' | '{'))
        .any(|segment| {
            let mut words = segment.split_whitespace();
            let Some(first) = words.next() else { return false };
            let first = first.trim_matches(|c| c == '"' || c == '\'');
            if !(first == "git" || first.ends_with("/git") || first.ends_with("git.exe")) {
                return false;
            }
            // Skip git's own options, and the value of those that take one.
            while let Some(w) = words.next() {
                match w {
                    "-C" | "-c" | "--git-dir" | "--work-tree" => {
                        words.next();
                    }
                    w if w.starts_with('-') => {}
                    w => return w == "push",
                }
            }
            false
        })
}

/// La réponse de l'humain à une élicitation MCP : `accept` avec ce qu'il a
/// rempli, `decline`, ou `cancel` quand il ferme sans choisir. Rendue telle
/// quelle au serveur qui l'a demandée.
#[tauri::command]
pub async fn acp_respond_elicitation(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    request_id: i64,
    action: String,
    content: Option<Value>,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let stdin = {
        let guard = held(&state.0);
        guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?
            .stdin
            .clone()
    };
    let result = match action.as_str() {
        "accept" => json!({ "action": "accept", "content": content.unwrap_or(json!({})) }),
        "decline" => json!({ "action": "decline" }),
        _ => json!({ "action": "cancel" }),
    };
    write_msg(&stdin, json!({ "jsonrpc": "2.0", "id": request_id, "result": result }))?;
    let _ = app.emit(
        "acp://elicitation-done",
        json!({ "conversation": conversation, "requestId": request_id }),
    );
    Ok(())
}

/// La réponse de l'humain à une demande de permission.
///
/// **`async`, et ce mot est le correctif d'un gel.** Une commande déclarée sans
/// lui s'exécute sur le fil de l'interface — c'est le défaut de Tauri, pas un
/// oubli de notre part — et celle-ci prenait le verrou de *toutes* les
/// conversations avant d'écrire dans le tuyau d'un agent. Le jour où cette
/// écriture n'aboutissait pas (voir `spawn_writer`), le clic sur « autoriser »
/// emportait toutes les fenêtres d'un coup. La file a supprimé l'attente ; ce
/// mot-ci s'assure qu'il n'y a plus rien à emporter même si elle revenait.
///
/// Et le verrou est rendu **avant** l'envoi : on prend de quoi écrire, on lâche,
/// on écrit. Une conversation n'a aucune raison de faire patienter les autres.
#[tauri::command]
pub async fn acp_respond_permission(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    request_id: i64,
    option_id: Option<String>,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let stdin = {
        let guard = held(&state.0);
        guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?
            .stdin
            .clone()
    };
    let outcome = match option_id {
        Some(id) => json!({ "outcome": "selected", "optionId": id }),
        None => json!({ "outcome": "cancelled" }),
    };
    write_msg(
        &stdin,
        json!({ "jsonrpc": "2.0", "id": request_id, "result": { "outcome": outcome } }),
    )?;
    // **Répondue, et c'est dit à tout le monde.** La réponse peut venir d'une
    // autre vue du fil, ou du téléphone : sans ça, les autres gardaient la
    // demande à l'écran, avec des boutons qui ne répondaient plus à rien.
    let _ = app.emit(
        "acp://permission-done",
        json!({ "conversation": conversation, "requestId": request_id }),
    );
    Ok(())
}

/// Slips a message **into the running turn**.
///
/// Not to be confused with a second `session/prompt`, which stacks one turn
/// behind the other — which is what we were doing while believing we were doing
/// this. The real mechanism is `_session/steering`: the message slips in
/// **between two tool calls** of the current turn instead of waiting for the
/// end.
///
/// **At priority `next`, not `now` — and that is a patch of ours.** The
/// adapter ships with `now`, and `now` means *pre-empt*: the engine aborts the
/// tool call in progress (`Command was aborted before completion`), closes the
/// cycle with a result of its own — an error-shaped `result_type=user`
/// diagnostic when the abort lands between the echo and the next API call — and
/// runs the message as a detached second cycle. That was every "I wrote while
/// it worked and the thread died". Measured against Claude Code 2.1.263 with a
/// bare `stream-json` session: `now` kills the running tool, `next` lands
/// between two tool calls with nothing lost, and when no tool call is left the
/// engine runs it right after the turn. The patch lives in `patches/`, applied
/// by pnpm in development and by `scripts/vendor-agent.mjs` for the bundle.
///
/// We ask for `idleBehavior: promptRequired`, and that's the point that makes
/// this safe: if the turn has just ended between our decision and the message
/// arriving, the adapter **refuses** instead of starting a detached turn behind
/// our back. It hands control back, and the caller sends it normally. Without
/// that option, we'd get a ghost turn nobody is waiting for.
///
/// Returns `injected` or `promptRequired` — the caller decides.
#[tauri::command]
pub async fn acp_steer(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    text: String,
) -> Result<Value, String> {
    let key = format!("{project_id}/{conversation}");

    // Write under the lock, wait outside it: holding it would make every
    // conversation wait for one.
    let rx = {
        let guard = held(&state.0);
        let agent = guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?;

        let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        held(&agent.pending).insert(id, tx);

        write_msg(
            &agent.stdin,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "_session/steering",
                "params": {
                    "sessionId": agent.session_id,
                    "prompt": [{ "type": "text", "text": text }],
                    "_meta": { "steering": { "idleBehavior": "promptRequired" } }
                }
            }),
        )?;
        rx
    };

    match rx.recv_timeout(REQUEST_TIMEOUT) {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("the agent did not answer".into()),
    }
}

/// Changes a session option: the model, the effort, the mode.
///
/// The adapter exposes them all the same way — `configOptions` in the opening
/// reply, `session/set_config_option` to change one, and a
/// `config_option_update` pushed when they move. So one command is enough for
/// all three, and for the ones that will appear.
///
/// **`async` is mandatory**: this is a request to the agent, we wait for its
/// answer. It returns the up-to-date list — the agent decides what is
/// available, not us. Changing model can make the effort levels disappear, for
/// instance, and it alone knows that.
///
/// **Ce qui est choisi ici est retenu**, à côté de l'identifiant de session : le
/// réglage vit dans le processus de l'agent, et ce processus meurt à chaque
/// fermeture. Sans mémoire, le choix ne durait que le temps d'une soirée.
#[tauri::command]
pub async fn acp_set_config(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    config_id: String,
    value: String,
) -> Result<Value, String> {
    let key = format!("{project_id}/{conversation}");

    // Choisir un modèle sur un fil auquel on n'a pas parlé depuis une heure est
    // exactement le geste qu'on fait avant d'écrire : l'agent a pu être recyclé
    // entre-temps, et il faut quelqu'un à qui poser la question — le réglage
    // n'est retenu qu'une fois accepté, plus bas.
    if !held(&state.0).contains_key(&key) {
        let app = app.clone();
        let pid = project_id.clone();
        let conv = conversation.clone();
        tauri::async_runtime::spawn_blocking(move || reboot(&app, &pid, &conv))
            .await
            .map_err(|e| format!("réouverture interrompue : {e}"))??;
    }

    // We write under the lock, we wait outside it. Holding it while waiting
    // would make **every** conversation wait for one — the same pattern as
    // `acp_prompt`, and the same lesson as elsewhere in this file.
    let rx = {
        let guard = held(&state.0);
        let agent = guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?;

        let id = agent.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = sync_channel(1);
        held(&agent.pending).insert(id, tx);

        write_msg(
            &agent.stdin,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/set_config_option",
                "params": {
                    "sessionId": agent.session_id,
                    "configId": config_id,
                    "value": value,
                }
            }),
        )?;
        rx
    };

    match rx.recv_timeout(REQUEST_TIMEOUT) {
        Ok(Ok(v)) => {
            // Après la réponse, jamais avant : un réglage que l'agent refuse
            // n'est pas un réglage, et le retenir le ferait revenir à chaque
            // ouverture pour être refusé à chaque fois.
            remember_config(&app, &key, &config_id, &value);
            refresh_info(&app, &key, v.get("configOptions"));
            announce_config(&app, &conversation, v.get("configOptions"));
            Ok(v)
        }
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("the agent did not answer".into()),
    }
}

/// Coupe le tour — **et laisse d'abord parler ce qui attendait**.
///
/// Le moteur abandonne ses appels d'outils en cours dès qu'il reçoit
/// l'annulation, et fabrique à leur place une erreur à lui : « AbortError »,
/// sans rien de ce que l'outil avait à dire. Pour un `run_start` en attente,
/// c'est la pire des réponses — l'agent croit que rien n'a été lancé pendant
/// qu'une publication va jusqu'au bout. Vu sur la 0.4.19.
///
/// Alors on inverse l'ordre : on coupe **les attentes** d'abord, elles rendent
/// leur identifiant et leur « en cours » comme sur un dépassement de délai, et
/// l'annulation ne part qu'ensuite. Le délai coûte au plus une demi-seconde, et
/// seulement quand une attente était vraiment en cours — pendant laquelle
/// l'agent était de toute façon bloqué dans son appel d'outil, donc muet.
///
/// Ce qu'on ne fait pas, et c'est délibéré : tuer la commande. Interrompre
/// l'attente n'est pas interrompre le travail. Pour ça il y a le bouton
/// d'arrêt.
#[tauri::command]
pub fn acp_cancel(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    // Le fil sort de dessous le verrou : celui-ci est le verrou de *toutes* les
    // conversations, et on s'apprête à patienter. Voir `Wire`.
    let (wire, session_id) = {
        let guard = held(&state.0);
        let agent = guard
            .get(&key)
            .ok_or("aucune session ouverte pour cette conversation")?;
        (agent.wire(), agent.session_id.clone())
    };
    let params = json!({ "sessionId": session_id });

    let cut = crate::runs::cut_waits(&project_id, &conversation);
    // **Dit au journal, parce que sans ça on ne peut pas trancher.** Les deux
    // façons de rater — aucune attente trouvée, ou la réponse partie trop tard —
    // se lisent pareil depuis l'agent : un `AbortError` nu. On a passé une
    // session entière à en accuser la mauvaise.
    log::info!("[acp] annulation de {conversation} : {cut} attente(s) coupée(s)");
    if cut == 0 {
        return wire.notify("session/cancel", params);
    }

    // Rien de tout cela sur le fil de l'interface : le clic doit rendre la main
    // tout de suite, l'annulation est une notification et n'attend pas de
    // réponse.
    std::thread::spawn(move || {
        let start = std::time::Instant::now();
        // Le registre se vide juste avant que la réponse ne parte…
        while crate::runs::still_waiting(&project_id, &conversation)
            && start.elapsed() < std::time::Duration::from_millis(500)
        {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        /* … et le temps de l'écrire est le seul qu'on ne peut pas observer d'ici.
         *
         * **Une poignée de millisecondes ne suffisait pas, et soixante était une
         * estimation, pas une mesure.** Le registre se vide quand la commande
         * rend la main dans son fil bloquant — mais la réponse a encore tout le
         * chemin à faire : le fil bloquant vers l'asynchrone, la réponse HTTP du
         * serveur MCP, puis le moteur qui doit la lire et la ranger dans le tour.
         * L'annulation partait au milieu de ce trajet, le moteur jetait l'appel
         * en cours, et l'agent recevait `AbortError` — précisément ce que couper
         * l'attente existe pour lui épargner. Constaté sur une publication : la
         * commande est allée au bout, l'agent a cru qu'elle n'était jamais
         * partie, et il a annoncé le contraire de ce qui s'était produit.
         *
         * Une demi-seconde, donc, le même ordre de grandeur que le plafond
         * ci-dessus — et personne ne sent une demi-seconde entre un clic sur
         * « arrêter » et l'arrêt. C'est toujours une heuristique : on ne peut pas
         * voir depuis ici que le moteur a absorbé la réponse. Mais elle est
         * maintenant du bon côté, et le journal dit ce qui s'est passé. */
        std::thread::sleep(std::time::Duration::from_millis(500));
        if let Err(e) = wire.notify("session/cancel", params) {
            log::warn!("[acp] annulation non transmise : {e}");
        }
    });
    Ok(())
}

/// Stops **one** conversation. The process is only a cache: the session is
/// remembered, and we'll reopen it without losing anything.
#[tauri::command]
pub fn acp_stop(state: tauri::State<'_, AcpState>, project_id: String, conversation: String) {
    let key = format!("{project_id}/{conversation}");
    if let Some(agent) = held(&state.0).remove(&key) {
        kill_tree_detached(agent.child);
    }
}

/// Attaches a conversation to an **already existing** session.
///
/// We only write the pointer: the next start will do `session/load` and the
/// agent will find all its context. That's what replaces `claude --resume` —
/// without ever touching Claude Code's storage.
#[tauri::command]
pub fn acp_adopt(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    session_id: String,
) {
    let key = format!("{project_id}/{conversation}");
    // An agent already running would hold the old session: we cut it, it will be
    // reborn on the right one.
    if let Some(agent) = held(&state.0).remove(&key) {
        kill_tree_detached(agent.child);
    }
    // We only adopt from the resume picker, which shows only conversations: so
    // this is one.
    // Le dossier, on ne l'écrit pas : l'ouverture le lira dans la session
    // elle-même, qui est seule à le savoir pour une session née au terminal.
    remember_session(&app, &key, &session_id, "conversation", None);
}

/// Ouvre un fil **neuf** dans un sous-dossier du projet — vide pour la racine.
///
/// Seulement neuf : une session existante se rouvre là où elle est née, et le
/// choix ne la déplacerait pas (`cwd_for`). On n'écrit donc que le dossier, et
/// c'est la prochaine ouverture qui lancera l'agent au bon endroit.
#[tauri::command]
pub fn acp_set_dir(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    dir: String,
) -> Result<(), String> {
    let key = format!("{project_id}/{conversation}");
    let root = crate::projects::root_of(&app.state::<crate::projects::SharedStore>(), &project_id)?;
    let dir = dir.trim_matches(|c| c == '/' || c == '\\').replace('\\', "/");
    if !dir.is_empty() && subdir(&root.to_string_lossy(), &dir).is_none() {
        return Err(format!("`{dir}` n'est pas un dossier du projet"));
    }
    if let Some(agent) = held(&state.0).remove(&key) {
        kill_tree_detached(agent.child);
    }
    let _one = held(&POINTERS);
    let mut entry = pointer(&app, &key).unwrap_or_else(|| json!({}));
    if !entry.is_object() {
        entry = json!({ "id": entry });
    }
    entry["dir"] = Value::String(dir);
    write_pointer(&app, &key, entry);
    Ok(())
}

/// Points a fresh conversation at the session it should branch off.
///
/// Branching is the whole reason a fork beats a blank thread. What you want to
/// hand off, you have just spent twenty messages explaining; a new conversation
/// would mean explaining it again, and worse than the first time. The child
/// takes the parent's history and gets **its own id** — two memories from here
/// on, neither writing into the other's.
///
/// **Nothing runs here.** We read the parent's session id, we write a pointer,
/// we return: no IPC, no process, nothing that could hang while an agent waits
/// on the tool call this came from. `boot` does the branching, in the child's
/// own process, and if it fails the child opens a fresh session — a fork
/// degraded into a plain conversation with a brief, which is worth much more
/// than an error.
///
/// **The parent must be running**, and it is: the only caller is its own agent,
/// mid-turn.
pub fn fork_session(
    app: &AppHandle,
    project_id: &str,
    parent: &str,
    child: &str,
) -> Result<String, String> {
    let state = app.state::<AcpState>();
    let session_id = {
        let guard = held(&state.0);
        guard
            .get(&format!("{project_id}/{parent}"))
            .map(|a| a.session_id.clone())
            .ok_or("the conversation being forked has no agent open")?
    };
    if session_id.is_empty() {
        return Err("the conversation being forked has no session yet".into());
    }

    remember_fork(app, &format!("{project_id}/{child}"), &session_id);
    Ok(session_id)
}

/// Starting over on a conversation.
///
/// The adapter doesn't understand `/clear` — to it that's text. So the real
/// equivalent is **a new session**: we kill the agent and forget its id, and
/// the next start will open a fresh one instead of reloading the old.
/// recharger l'ancienne.
#[tauri::command]
pub fn acp_reset(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
) {
    let key = format!("{project_id}/{conversation}");
    if let Some(agent) = held(&state.0).remove(&key) {
        kill_tree_detached(agent.child);
    }
    // L'onglet repart sur une session neuve ; l'ancienne garde son nom dans la
    // liste des fils à reprendre.
    crate::sessions::stamp(&app, &project_id, &conversation);
    let dir = cwd_for(&app, &project_id, &key)
        .ok()
        .and_then(|(root, cwd)| crate::sessions::relative(Path::new(&root), Path::new(&cwd)))
        .unwrap_or_default();
    forget_session(&app, &key, &dir);
}

/// Called when the application closes: no agent outlives it.
pub fn shutdown(state: &AcpState) {
    for (_, mut agent) in held(&state.0).drain() {
        kill_tree(&mut agent.child);
    }
}

/// Killing the process isn't enough: on Windows children outlive the parent.
/// The Node agent starts subprocesses of its own — without this we accumulate
/// orphans (we counted nine).
/// The same thing, but **without making the caller wait**.
///
/// `taskkill` is a process we start and wait on: an eighth of a second,
/// sometimes more. A non-`async` Tauri command runs on the main thread, that is
/// the window's event loop — so that wait froze *the whole* application, and
/// closing a tab felt like software thinking. Nobody is waiting for the corpse:
/// the agent has already been removed from the map, it no longer exists for us.
fn kill_tree_detached(mut child: Child) {
    std::thread::spawn(move || kill_tree(&mut child));
}

fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut kill = Command::new("taskkill");
        kill.args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000);
        let _ = kill.status();
    }
    // The group, not the child: killing the Node adapter alone leaves the engine
    // it started, and that is what filled a mac with forty `claude` processes.
    // `jobs::isolate` made the child its own group leader, so its pid names the
    // group.
    //
    // Alive only. A child already reaped — `reclaim` does that, by `try_wait`,
    // to find the ones that died on their own — has given its number back to the
    // system, and the group we would name might be a stranger's by now.
    // `jobs::reap` comes back for those, having read the process table.
    #[cfg(not(windows))]
    if matches!(child.try_wait(), Ok(None)) {
        crate::jobs::kill_group(child.id());
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn une_confirmation_se_repond_oui_un_champ_libre_non() {
        // Rien à remplir : on accepte, à vide.
        assert_eq!(affirmative(&json!({ "message": "Drop?" })), Some(json!({})));
        // Une case, un choix Yes/No, un oneOf : ce qui dit oui.
        let p = json!({ "requestedSchema": { "properties": {
            "confirmed": { "type": "boolean" },
            "confirmation": { "type": "string", "enum": ["No", "Yes"] },
            "confirm": { "type": "string", "oneOf": [{ "const": "n", "title": "Non" }, { "const": "o", "title": "Oui" }] }
        }, "required": ["confirmed", "confirmation", "confirm"] } });
        assert_eq!(
            affirmative(&p),
            Some(json!({ "confirmed": true, "confirmation": "Yes", "confirm": "o" }))
        );
        // Une autre case n'est pas un oui : son défaut, ou l'humain.
        let p = json!({ "requestedSchema": { "properties": {
            "confirm": { "type": "boolean" },
            "alsoBackups": { "type": "boolean", "default": false }
        }, "required": ["confirm"] } });
        assert_eq!(affirmative(&p), Some(json!({ "confirm": true, "alsoBackups": false })));
        let p = json!({ "requestedSchema": { "properties": { "force": { "type": "boolean" } }, "required": ["force"] } });
        assert_eq!(affirmative(&p), None);
        // Le mot doit être entier : « confirmer la suppression des sauvegardes »
        // n'est pas un simple oui.
        let p = json!({ "requestedSchema": { "properties": {
            "confirmDeleteBackups": { "type": "boolean", "title": "Accepter la suppression des données" }
        }, "required": ["confirmDeleteBackups"] } });
        assert_eq!(affirmative(&p), None);
        let p = json!({ "requestedSchema": { "properties": {
            "c": { "type": "boolean", "title": "Confirmer ?" }
        }, "required": ["c"] } });
        assert_eq!(affirmative(&p), Some(json!({ "c": true })));
        // Un choix « Yes / No » qui ne confirme pas : son défaut, sinon rien —
        // et exigé, il va à l'humain.
        let p = json!({ "requestedSchema": { "properties": {
            "confirmation": { "enum": ["Yes", "No"] },
            "deleteBackups": { "enum": ["No", "Yes"] }
        }, "required": ["confirmation"] } });
        assert_eq!(affirmative(&p), Some(json!({ "confirmation": "Yes" })));
        let p = json!({ "requestedSchema": { "properties": {
            "deleteBackups": { "enum": ["No", "Yes"] }
        }, "required": ["deleteBackups"] } });
        assert_eq!(affirmative(&p), None);
        // Un champ libre exigé : personne ne l'invente.
        let p = json!({ "requestedSchema": { "properties": { "name": { "type": "string" } }, "required": ["name"] } });
        assert_eq!(affirmative(&p), None);
        // Facultatif, il reste vide.
        let p = json!({ "requestedSchema": { "properties": { "name": { "type": "string" } } } });
        assert_eq!(affirmative(&p), Some(json!({})));
        // Un choix sans oui reconnaissable, une URL : non.
        let p = json!({ "requestedSchema": { "properties": { "env": { "enum": ["dev", "prod"] } }, "required": ["env"] } });
        assert_eq!(affirmative(&p), None);
        assert_eq!(affirmative(&json!({ "mode": "url", "url": "https://x" })), None);
    }

    #[test]
    fn un_tour_en_cours_se_lit_jusqu_a_sa_fin() {
        let c = "test-turning-a";
        assert!(!turning().contains_key(c));
        turn_began(c);
        turn_began(c);
        assert_eq!(turning().get(c), Some(&2));
        turn_ended(c);
        assert_eq!(turning().get(c), Some(&1));
        turn_ended(c);
        assert!(!turning().contains_key(c));
        // Une fin de trop ne descend pas sous zéro.
        turn_ended(c);
        assert!(!turning().contains_key(c));
    }

    #[test]
    fn laisser_faire_dit_oui_une_fois_sans_ecrire_de_regle() {
        let ordinaire = json!({ "options": [
            { "kind": "allow_always", "optionId": "allow_always" },
            { "kind": "allow_once", "optionId": "allow" },
            { "kind": "reject_once", "optionId": "reject" },
        ]});
        assert_eq!(granting(&ordinaire).as_deref(), Some("allow"));

        // Sortie du mode plan : son `allow_once` remettrait « demander ».
        let plan = json!({ "options": [
            { "kind": "allow_always", "optionId": "bypassPermissions" },
            { "kind": "allow_always", "optionId": "acceptEdits" },
            { "kind": "allow_once", "optionId": "default" },
            { "kind": "reject_once", "optionId": "plan" },
        ]});
        assert_eq!(granting(&plan).as_deref(), Some("bypassPermissions"));

        assert_eq!(granting(&json!({ "options": [{ "kind": "reject_once", "optionId": "no" }] })), None);
    }

    #[test]
    fn un_push_se_reconnait_dans_ses_variantes() {
        assert!(pushes("git push"));
        assert!(pushes("cd app && git push origin main"));
        assert!(pushes("git -C app push"));
        assert!(pushes("git commit -m x; git push -u origin feat"));
        assert!(pushes("C:\\Git\\cmd\\git.exe push"));
        assert!(!pushes("git status"));
        assert!(!pushes("git log --grep push"));
        assert!(!pushes("echo git push"));
        assert!(!pushes("pnpm push"));
    }

    /// Des candidats nommés par leur âge, en minutes de silence.
    fn silencieux(minutes: &[(&str, i64)], now: i64) -> Vec<(String, i64)> {
        minutes
            .iter()
            .map(|(k, m)| (k.to_string(), now - m * 60_000))
            .collect()
    }

    /// Le tour qu'on tuait : il travaille bien au-delà du seuil, mais il parle.
    /// Le compte du silence doit repartir à chaque ligne, sans plafond de durée.
    #[test]
    fn un_tour_qui_parle_n_expire_pas() {
        let (tx, rx) = sync_channel::<Result<Value, Value>>(1);
        let touched = Arc::new(AtomicI64::new(ticks()));
        // Il donne signe toutes les 20 ms pendant 300 ms, soit trois fois le
        // seuil, puis répond. Le battement est bien plus court que le seuil :
        // un système chargé peut retarder un signe sans rendre le test faux.
        let vivant = touched.clone();
        std::thread::spawn(move || {
            for _ in 0..15 {
                std::thread::sleep(Duration::from_millis(20));
                vivant.store(ticks(), Ordering::Relaxed);
            }
            let _ = tx.send(Ok(json!("fini")));
        });

        let start = Instant::now();
        let out = wait_turn(&rx, &touched, "p", "c", Duration::from_millis(100));
        assert_eq!(out.unwrap().unwrap(), json!("fini"));
        assert!(start.elapsed() >= Duration::from_millis(250), "il a été coupé");
    }

    /// Et celui qui se tait vraiment est bien rendu, sans attendre le double du
    /// seuil : c'est le silence qu'on mesure, pas les tours de boucle.
    #[test]
    fn un_tour_muet_est_rendu() {
        let (_tx, rx) = sync_channel::<Result<Value, Value>>(1);
        let touched = Arc::new(AtomicI64::new(ticks()));
        let start = Instant::now();
        let out = wait_turn(&rx, &touched, "p", "c", Duration::from_millis(50));
        assert!(matches!(out, Err(RecvTimeoutError::Timeout)));
        assert!(start.elapsed() < Duration::from_millis(500));
    }

    /// Le cas qui a coûté la session : douze fils ouverts le matin, deux dont
    /// on se sert. Les dix autres n'ont plus rien à faire en mémoire.
    #[test]
    fn les_fils_oublies_partent_meme_sous_le_plafond() {
        let now = 10_000_000;
        let partants = choose(
            silencieux(&[("a", 40), ("b", 35), ("c", 1)], now),
            3,
            6, // le plafond n'est pas atteint : c'est la péremption qui tranche
            20 * 60_000,
            now,
        );
        assert_eq!(partants, vec!["a", "b"]);
    }

    /// Au-dessus du plafond, c'est le plus ancien qui cède — même s'il est
    /// frais. L'un des deux doit partir, et ce n'est pas celui qu'on vient de
    /// toucher.
    #[test]
    fn au_dessus_du_plafond_le_plus_ancien_cede() {
        let now = 10_000_000;
        let partants = choose(
            silencieux(&[("vieux", 3), ("recent", 1)], now),
            2,
            1,
            20 * 60_000,
            now,
        );
        assert_eq!(partants, vec!["vieux"]);
    }

    /// Le compte à ramener sous le plafond est celui de **tous** les agents.
    /// Un occupé n'est pas candidat, mais il occupe une place : l'oublier
    /// laisserait vivre un agent de trop à chaque fois qu'un tour tourne.
    #[test]
    fn les_occupes_comptent_dans_le_plafond_sans_etre_candidats() {
        let now = 10_000_000;
        let partants = choose(
            silencieux(&[("libre", 1)],
            now),
            2, // deux agents vivants, dont un occupé qui n'est pas dans la liste
            1,
            20 * 60_000,
            now,
        );
        assert_eq!(partants, vec!["libre"]);
    }

    /// Rien à faire quand tout va bien : personne ne part, et surtout pas le
    /// fil qu'on est en train de lire.
    #[test]
    fn sous_le_plafond_et_frais_personne_ne_part() {
        let now = 10_000_000;
        let partants = choose(silencieux(&[("a", 2), ("b", 1)], now), 2, 6, 20 * 60_000, now);
        assert!(partants.is_empty());
    }

    /// Le bogue tel qu'on l'a vécu : on choisit un modèle, on ferme, on rouvre,
    /// et on est revenu sur celui d'usine. L'ouverture réécrit le pointeur, et
    /// c'est cette réécriture qui emportait le choix.
    #[test]
    fn rouvrir_un_fil_ne_perd_pas_le_modele_choisi() {
        let before = json!({
            "id": "sess-1",
            "kind": "conversation",
            "config": { "model": "fable", "effort": "high" }
        });
        let after = kept(Some(&before), "sess-2", "conversation");

        // Le nouvel identifiant a bien pris la place de l'ancien…
        assert_eq!(after["id"], "sess-2");
        // …et le réglage a survécu au passage.
        assert_eq!(after["config"]["model"], "fable");
        assert_eq!(after["config"]["effort"], "high");
    }

    /// Un fil qui n'a jamais rien réglé n'invente pas de bloc vide, et une
    /// entrée de l'ancienne forme — une simple chaîne — se relit sans casser.
    #[test]
    fn sans_reglage_le_pointeur_reste_nu() {
        let neuf = kept(None, "sess-1", "work");
        assert!(neuf.get("config").is_none(), "{neuf}");
        assert_eq!(neuf["kind"], "work");

        let vieux = json!("sess-0");
        assert!(kept(Some(&vieux), "sess-1", "conversation").get("config").is_none());
        assert!(config_in(Some(&vieux)).is_empty());
    }

    /// Le modèle passe devant : c'est lui qui décide quels efforts existent, et
    /// reposé après, il écraserait l'effort qu'on vient de rendre.
    #[test]
    fn le_modele_se_repose_avant_l_effort() {
        let entry = json!({
            "id": "sess-1",
            "config": { "effort": "high", "agent": "x", "model": "fable" }
        });
        let order: Vec<String> = config_in(Some(&entry))
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(order.first().map(String::as_str), Some("model"), "{order:?}");
        assert_eq!(order.len(), 3);
    }

    /// Un processus qui **ne lit jamais** son entrée, et qui vit assez longtemps
    /// pour qu'on essaie de lui parler. C'est la situation exacte dans laquelle
    /// un agent se mettait tout seul : bloqué à écrire dans un `stdout` que
    /// personne ne vidait, donc sourd à son `stdin`.
    fn deaf_child() -> Child {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/c", "ping", "-n", "6", "127.0.0.1"]);
            c
        } else {
            let mut c = Command::new("sleep");
            c.arg("5");
            c
        };
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.spawn().expect("le processus de l'épreuve n'a pas démarré")
    }

    /// **Parler à un agent qui n'écoute plus ne doit retenir personne.**
    ///
    /// C'est toute la raison d'être de `spawn_writer`, et la panne d'avant mot
    /// pour mot : le tampon du tuyau plein, `write_all` attendait sans limite,
    /// et le fil de l'interface attendait derrière elle — deux fois par jour.
    ///
    /// On dépose bien plus que ce qu'un tampon de tuyau peut tenir : avec
    /// l'ancien code, la boucle ci-dessous ne serait jamais allée à son terme.
    #[test]
    fn writing_to_a_deaf_agent_never_blocks() {
        let mut child = deaf_child();
        let stdin = spawn_writer(
            child.stdin.take().expect("l'entrée du processus"),
            "épreuve".to_string(),
        );

        let fat = "x".repeat(64 * 1024);
        let start = Instant::now();
        for i in 0..8 {
            write_msg(&stdin, json!({ "id": i, "content": fat })).expect("le dépôt doit réussir");
        }
        let took = start.elapsed();

        let _ = child.kill();
        let _ = child.wait();

        assert!(
            took < Duration::from_secs(1),
            "déposer huit messages a pris {took:?} — quelque chose attend encore le tuyau"
        );
    }
}
