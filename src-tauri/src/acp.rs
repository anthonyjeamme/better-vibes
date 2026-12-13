//! Les agents des conversations, quel que soit leur fournisseur.
//!
//! Le fichier garde son nom d'avant, quand il ne parlait qu'ACP. Il ne parle
//! plus à aucun agent lui-même : il tient la carte des sessions ouvertes (une
//! par conversation), leurs pointeurs sur le disque, le recyclage, et il passe
//! le reste à la brique `agents` — qui sait si c'est Claude ou Codex.
//!
//! Ce qui sort vers l'interface est dans **notre** format (`agent://event`),
//! jamais celui d'un fournisseur. Seul `oneshot`, plus bas, parle encore ACP
//! en direct : les agents ponctuels ne sont pas encore passés par la brique.
//!
//! The prompt turn is **not** blocking on the command side: it goes off in a
//! thread and its end reaches the UI through the `acp://turn-end` event.
//! Otherwise the command would stay open for minutes.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use agents::clock::ticks;
use agents::fsgate::{within, OUTSIDE};
use agents::{Event, Host, Permission, Procs, Provider, Session, Started, Verdict};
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

type Pending = Arc<Mutex<HashMap<i64, std::sync::mpsc::SyncSender<Result<Value, Value>>>>>;

pub struct Agent {
    /// La session, chez son fournisseur. Elle seule parle à l'agent.
    session: Arc<dyn Session>,
    /// `claude` ou `codex` : retenu avec le pointeur, pour rouvrir chez le bon.
    pub provider: String,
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
    let mut doomed: Vec<(String, Arc<dyn Session>)> = Vec::new();
    {
        let mut guard = held(&state.0);

        // D'abord les morts : un agent tombé tout seul occupait sa place dans
        // le compte, et on aurait recyclé un vivant pour lui faire de la place.
        let gone: Vec<String> = guard
            .iter()
            .filter(|(_, a)| !a.session.alive())
            .map(|(k, _)| k.clone())
            .collect();
        for key in gone {
            if let Some(agent) = guard.remove(&key) {
                doomed.push((key, agent.session));
            }
        }

        // Puis les inactifs. « Occupé » : un tour ou une requête attend une
        // réponse — la session le sait, aucun registre à tenir ici.
        let idlers: Vec<(String, i64)> = guard
            .iter()
            .filter(|(k, a)| Some(k.as_str()) != keep && !a.session.busy())
            .map(|(k, a)| (k.clone(), a.session.last_heard()))
            .collect();

        for key in choose(idlers, guard.len(), max, idle.as_millis() as i64, now) {
            if let Some(agent) = guard.remove(&key) {
                doomed.push((key, agent.session));
            }
        }
    }

    for (key, session) in doomed {
        log::info!(
            "[acp] `{key}` recyclé{} : sa session est sur le disque, elle repart au message suivant.",
            if tight { ", la machine est à l'étroit" } else { "" }
        );
        session.kill();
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
    for field in ["config", "dir", "provider"] {
        if let Some(v) = previous.and_then(|e| e.get(field)) {
            entry[field] = v.clone();
        }
    }
    entry
}

/// Le fournisseur d'un fil : `claude` tant qu'on n'a rien choisi d'autre —
/// c'est ce qu'étaient tous les fils d'avant.
fn provider_in(entry: Option<&Value>) -> String {
    entry
        .and_then(|e| e.get("provider"))
        .and_then(Value::as_str)
        .unwrap_or(CLAUDE)
        .to_string()
}

const CLAUDE: &str = "claude";
const CODEX: &str = "codex";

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
    if let Some(info) = guard.get_mut(key).and_then(|a| a.info.as_object_mut()) {
        info.insert("config".into(), options.clone());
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
///
/// Le fournisseur et ses réglages restent aussi : repartir à zéro sur un fil
/// Codex ne le renvoie pas chez Claude.
fn forget_session(app: &AppHandle, key: &str, dir: &str) {
    let _one = held(&POINTERS);
    let previous = pointer(app, key);
    edit_pointers(app, key, |obj| {
        let mut entry = Map::new();
        if !dir.is_empty() {
            entry.insert("dir".into(), json!(dir));
        }
        for field in ["provider", "config"] {
            if let Some(v) = previous.as_ref().and_then(|e| e.get(field)) {
                entry.insert(field.into(), v.clone());
            }
        }
        if entry.is_empty() {
            obj.remove(key);
        } else {
            obj.insert(key.to_string(), Value::Object(entry));
        }
    });
}

/// Le fil change de fournisseur : sa session ne le suit pas — une mémoire de
/// Claude ne se rouvre pas chez Codex. On garde le dossier, on pose le
/// fournisseur et son modèle ; l'ouverture suivante part d'une session neuve.
fn switch_provider(app: &AppHandle, key: &str, provider: &str, model: &str) {
    let _one = held(&POINTERS);
    let previous = pointer(app, key);
    let mut entry = json!({ "provider": provider, "config": { "model": model } });
    if let Some(kind) = previous.as_ref().and_then(|e| e.get("kind")) {
        entry["kind"] = kind.clone();
    }
    if let Some(dir) = previous.as_ref().and_then(|e| e.get("dir")) {
        entry["dir"] = dir.clone();
    }
    write_pointer(app, key, entry);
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

/// Codex, et ce qu'il faut pour le lancer.
///
/// **Le lanceur npm, pas le binaire qu'il contient.** `npm i -g @openai/codex`
/// pose un `codex.cmd` qui appelle `node …/bin/codex.js`, et c'est ce script
/// qui trouve le binaire de la plateforme et prépare son environnement (son
/// `rg`, ses outils). Lancer le `.exe` du dessous à la main sauterait cette
/// préparation. Un `codex.exe` natif dans le PATH (installation sans npm)
/// passe en premier : il n'a pas de lanceur.
pub(crate) fn codex_launcher() -> Option<agents::Launcher> {
    if let Some(set) = std::env::var_os("CODEX_EXECUTABLE") {
        let p = PathBuf::from(set);
        if p.is_file() {
            return Some(agents::Launcher { program: p, args: vec![], env: vec![] });
        }
    }
    let path = std::env::var_os("PATH");
    let native = if cfg!(windows) { "codex.exe" } else { "codex" };
    if let Some(found) = in_path(path.as_deref(), native) {
        return Some(agents::Launcher { program: found, args: vec![], env: vec![] });
    }
    // Le script derrière le lanceur npm, à côté de `codex.cmd`.
    let shim = in_path(path.as_deref(), "codex.cmd").or_else(|| {
        std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("npm").join("codex.cmd"))
    })?;
    let script = shim
        .parent()?
        .join("node_modules")
        .join("@openai")
        .join("codex")
        .join("bin")
        .join("codex.js");
    if !script.is_file() {
        return None;
    }
    Some(agents::Launcher {
        program: node_exe()?,
        args: vec![script.to_string_lossy().to_string()],
        env: vec![],
    })
}

const NO_CODEX: &str = "Codex is not installed on this machine. Install it with `npm i -g @openai/codex`, sign in with `codex login`, then try again.";

/// What we say when it's missing. One sentence, and what to do.
const NO_CLAUDE: &str ="Claude Code is not installed on this machine. Install it from claude.com/download, then restart better-vibes.";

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
    // La commande shell de la demande ; son titre quand le fournisseur ne
    // donne pas la commande.
    cmd: &str,
) -> Option<crate::services::Service> {
    let cmd = squash(cmd);
    if cmd.is_empty() {
        return None;
    }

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
/// « Default » sous un projet qui a répondu « laisser faire ». Envoyé hors du
/// verrou, chacun sur son fil ; la réponse, quand elle vient, met le sélecteur
/// à jour. Un fournisseur qui n'a pas de réglage `mode` (Codex relit le mode à
/// chaque tour) répond sans rien changer.
pub fn apply_mode(app: &AppHandle, project_id: &str, mode: &str) {
    let state = app.state::<AcpState>();
    let targets: Vec<(String, Arc<dyn Session>, String)> = held(&state.0)
        .iter()
        .filter(|(_, a)| a.project_id == project_id)
        .map(|(k, a)| (k.clone(), a.session.clone(), a.provider.clone()))
        .collect();
    for (key, session, provider) in targets {
        let app = app.clone();
        let mode = mode.to_string();
        std::thread::spawn(move || match session.set_config("mode", &mode) {
            Ok(options) => {
                let conversation = key.split_once('/').map_or(key.as_str(), |(_, c)| c).to_string();
                let options = offered(&app, &provider, options);
                refresh_info(&app, &key, Some(&options));
                announce_config(&app, &conversation, Some(&options));
            }
            Err(e) => log::warn!("[acp] mode `{mode}` refusé sur {key} : {e}"),
        });
    }
}

/// L'application, telle qu'une session la voit : une par conversation.
///
/// C'est ici que vivent les règles du projet — elles ne dépendent pas du
/// fournisseur. Un `git push` au shell est refusé, un service déclaré ne se
/// lance pas à la main, « laisser faire » ne demande rien, et le reste va à
/// l'humain.
struct AppHost {
    app: AppHandle,
    project_id: String,
    /// L'identifiant nu, celui que l'interface écoute.
    conversation: String,
    /// La racine du projet : là où se lit le mode « laisser faire ».
    root: String,
    turn_text: Arc<Mutex<String>>,
    epoch: u64,
    /// Le fournisseur de la session : ses réglages annoncés en route gardent
    /// les modèles des autres dans le sélecteur.
    provider: String,
}

impl Host for AppHost {
    fn event(&self, event: Event) {
        let event = match event {
            Event::Text { text } => {
                held(&self.turn_text).push_str(&text);
                Event::Text { text }
            }
            // La liste que pousse l'agent ne connaît que ses propres modèles :
            // sans les autres, choisir Codex disparaîtrait au premier
            // changement d'effort.
            Event::Config { options } => {
                let merged = offered(&self.app, &self.provider, options);
                let key = format!("{}/{}", self.project_id, self.conversation);
                refresh_info(&self.app, &key, Some(&merged));
                Event::Config { options: serde_json::from_value(merged).unwrap_or_default() }
            }
            other => other,
        };
        let _ = self.app.emit(
            "agent://event",
            json!({ "conversation": self.conversation, "event": event }),
        );
    }

    fn permission(&self, request: &Permission) -> Verdict {
        let command = request.command.as_deref().unwrap_or("");
        if pushes(command) {
            log::info!("[acp] git push refusé depuis le shell : {command}");
            return Verdict::Refuse;
        }
        let asked = if command.is_empty() { request.title.as_str() } else { command };
        if let Some(service) = declared_service_in(&self.app, &self.project_id, asked) {
            let _ = self.app.emit(
                "acp://redirect",
                json!({
                    "conversation": self.conversation,
                    "serviceId": service.id,
                    "serviceName": service.name,
                }),
            );
            return Verdict::Refuse;
        }
        /*
         * **« Laisser faire » vaut aussi pour une session déjà ouverte.** Le
         * moteur ne lit son mode qu'à la naissance de la session : on relit le
         * réglage ici, à chaque demande — c'est lui la réponse, pas le souvenir
         * qu'en a le moteur.
         */
        if self.trusted() && request.options.iter().any(|o| o.kind.allows()) {
            return Verdict::Grant;
        }
        let _ = self.app.emit(
            "acp://permission",
            json!({ "conversation": self.conversation, "request": request }),
        );
        Verdict::Ask
    }

    // Un serveur MCP qui demande quelque chose à l'humain. **Le projet peut
    // avoir répondu d'avance** (`confirmations` = `auto`) : seulement quand un
    // oui suffit (`affirmative`) — un champ à remplir, on ne l'invente pas.
    fn elicitation(&self, request_id: i64, params: &Value) -> Option<Value> {
        let yes = affirmative(params);
        if let Some(content) = &yes {
            let store = self.app.state::<crate::projects::SharedStore>();
            if crate::settings::get(&store, &self.project_id, "confirmations") == "auto" {
                let message = params.get("message").and_then(Value::as_str).unwrap_or("");
                log::info!("[acp] confirmation acceptée d'office ({}) : {message}", self.conversation);
                let _ = self.app.emit(
                    "acp://auto-confirmed",
                    json!({ "conversation": self.conversation, "message": message }),
                );
                return Some(json!({ "action": "accept", "content": content }));
            }
        }
        let _ = self.app.emit(
            "acp://elicitation",
            json!({ "conversation": self.conversation, "requestId": request_id, "params": params, "affirmative": yes }),
        );
        None
    }

    // Avec son numéro : la fin de *ce* processus-là, pas la fin de la
    // conversation. Et s'il parle encore pour le fil : seul Rust sait qu'un
    // autre l'a remplacé, voir `CURRENT`.
    fn closed(&self) {
        let current = is_current(&format!("{}/{}", self.project_id, self.conversation), self.epoch);
        let _ = self.app.emit(
            "acp://closed",
            json!({ "conversation": self.conversation, "epoch": self.epoch, "current": current }),
        );
    }

    fn trusted(&self) -> bool {
        crate::claude::effective(Path::new(&self.root)) == crate::claude::BYPASS
    }
}

/// Les processus d'agent, isolés et tués comme l'application sait le faire.
struct AppProcs;

impl Procs for AppProcs {
    fn prepare(&self, cmd: &mut Command) {
        crate::jobs::isolate(cmd);
    }
    fn adopt(&self, child: &Child) {
        crate::jobs::adopt(child);
    }
    fn kill(&self, mut child: Child) {
        kill_tree(&mut child);
    }
}

/// Ce que Claude Code range sur le disque, lu par `sessions.rs`.
struct ClaudeFiles;

impl agents::acp::SessionFiles for ClaudeFiles {
    fn exists(&self, root: &Path, session_id: &str) -> bool {
        crate::sessions::session_exists(root, session_id)
    }
    fn ended_mid_turn(&self, root: &Path, session_id: &str) -> bool {
        crate::sessions::ended_mid_turn(root, session_id)
    }
}

/// Le fournisseur d'un fil, prêt à démarrer.
fn provider_for(app: &AppHandle, id: &str) -> Result<Box<dyn Provider>, String> {
    let procs: Arc<dyn Procs> = Arc::new(AppProcs);
    match id {
        CODEX => Ok(Box::new(agents::codex::Codex {
            launcher: codex_launcher().ok_or(NO_CODEX)?,
            procs,
        })),
        _ => {
            let script = agent_script(app).ok_or_else(|| {
                // Seen for real after an install: the message named a
                // `node_modules` path, which means nothing to someone who has
                // just installed an executable. It isn't theirs to fix.
                "The ACP adapter is missing from this installation. Reinstall better-vibes; if it happens again, report it."
                    .to_string()
            })?;
            let engine = claude_exe().ok_or(NO_CLAUDE)?;
            let node = node_exe().ok_or(NO_NODE)?;
            log::info!("[acp] moteur : {} · node : {}", engine.display(), node.display());
            Ok(Box::new(agents::acp::ClaudeAcp {
                launcher: agents::Launcher {
                    program: node,
                    args: vec![script.to_string_lossy().to_string()],
                    env: vec![
                        ("CLAUDE_CODE_EXECUTABLE".into(), engine.to_string_lossy().to_string()),
                        // **Le moteur coupe un appel d'outil à soixante
                        // secondes** — le défaut MCP. Or attendre est
                        // précisément ce qu'on offre pour les commandes longues
                        // (`run_start`, dix minutes au plus : `runs::WAIT_MAX`).
                        // Le moteur doit laisser passer plus que ça.
                        ("MCP_TOOL_TIMEOUT".into(), "900000".into()),
                    ],
                },
                procs,
                files: Arc::new(ClaudeFiles),
            }))
        }
    }
}

/// Les modèles des autres fournisseurs, pour le sélecteur commun.
///
/// Ceux de Codex se demandent à Codex (`model/list`), une fois par lancement
/// de l'application : ouvrir un `app-server` coûte une seconde, et la liste
/// ne bouge pas d'une heure à l'autre. Pas de Codex installé, pas d'entrée.
fn offers() -> Vec<agents::catalog::Offer> {
    static CODEX_MODELS: std::sync::OnceLock<Vec<agents::ConfigChoice>> = std::sync::OnceLock::new();
    let codex = CODEX_MODELS.get_or_init(|| {
        let Some(launcher) = codex_launcher() else { return vec![] };
        let cwd = std::env::temp_dir();
        let provider = agents::codex::Codex { launcher, procs: Arc::new(AppProcs) };
        match provider.models(&cwd.to_string_lossy()) {
            Ok(models) => models
                .into_iter()
                .map(|m| agents::ConfigChoice { value: m.id, name: m.name, description: m.description })
                .collect(),
            Err(e) => {
                log::warn!("[acp] modèles Codex illisibles : {e}");
                vec![]
            }
        }
    });
    vec![
        agents::catalog::Offer { provider: CLAUDE, label: "Claude", models: claude_models() },
        agents::catalog::Offer { provider: CODEX, label: "Codex", models: codex.clone() },
    ]
}

/// Les modèles de Claude, **tels qu'une session Claude les a annoncés la
/// dernière fois** : l'adaptateur ne les donne qu'à une session ouverte. Gardés
/// sur le disque, pour qu'un fil Codex rouvert demain puisse encore revenir à
/// Claude. Sans rien de connu, le modèle par défaut de Claude Code.
static CLAUDE_MODELS: Mutex<Option<Vec<agents::ConfigChoice>>> = Mutex::new(None);

fn claude_models_file() -> Option<PathBuf> {
    let dir = held(&APP_CONFIG).clone()?;
    Some(dir.join("claude-models.json"))
}

/// Le dossier de configuration de l'application, connu dès le démarrage.
static APP_CONFIG: Mutex<Option<PathBuf>> = Mutex::new(None);

fn claude_models() -> Vec<agents::ConfigChoice> {
    let mut cache = held(&CLAUDE_MODELS);
    if cache.is_none() {
        *cache = claude_models_file()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str(&raw).ok());
    }
    cache.clone().unwrap_or_else(|| {
        vec![agents::ConfigChoice { value: "default".into(), name: "Default".into(), description: None }]
    })
}

fn remember_claude_models(options: &[agents::ConfigOption]) {
    let Some(model) = options.iter().find(|o| o.id == "model") else { return };
    if model.options.is_empty() {
        return;
    }
    let mut cache = held(&CLAUDE_MODELS);
    if cache.as_ref() == Some(&model.options) {
        return;
    }
    *cache = Some(model.options.clone());
    if let Some(p) = claude_models_file() {
        let _ = crate::fsx::write_atomic(p, serde_json::to_string(&model.options).unwrap_or_default());
    }
}

/// À appeler au démarrage : retient où écrire, et demande à Codex ses modèles
/// en arrière-plan, pour que le premier fil ouvert ne l'attende pas.
pub fn warm_offers(app: &AppHandle) {
    *held(&APP_CONFIG) = app.path().app_config_dir().ok();
    std::thread::spawn(|| {
        let _ = offers();
    });
}

fn offer_of(provider: &str) -> agents::catalog::Offer {
    offers()
        .into_iter()
        .find(|o| o.provider == provider)
        .unwrap_or(agents::catalog::Offer { provider: CLAUDE, label: "Claude", models: vec![] })
}

/// Les réglages d'une session, avec les modèles des autres fournisseurs dans
/// le sélecteur — en JSON, prêts pour l'interface.
fn offered(_app: &AppHandle, provider: &str, options: Vec<agents::ConfigOption>) -> Value {
    if provider == CLAUDE {
        remember_claude_models(&options);
    }
    let merged = agents::catalog::merge(&offer_of(provider), options, &offers());
    serde_json::to_value(merged).unwrap_or(Value::Null)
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

    // **The lock is taken twice, and never held across the boot.** It is the
    // lock for *every* conversation: four columns reopening a project would
    // otherwise start in single file, each waiting for the previous one to
    // have booted and reloaded a whole session. So: a look under the lock, the
    // boot outside, and the insertion under the lock again.
    {
        let mut guard = held(&state.0);
        if let Some(agent) = guard.get(&key) {
            if agent.session.alive() && agent.cwd == cwd {
                // Rouvrir l'onglet est se servir de l'agent, même sans lui
                // écrire : sans cette marque, le fil qu'on vient d'afficher
                // serait le plus ancien de la liste et le premier recyclé.
                agent.session.touch();
                return Ok(agent.info.clone());
            }
            // Remove first, kill after: the lock is the one for *every*
            // conversation.
            let stale = guard.remove(&key).unwrap();
            stale.session.kill();
        }
    }

    // Un pointeur qu'on n'arrive pas à lire n'est pas un fil sans session : on
    // refuse d'ouvrir plutôt que d'en créer une neuve qui prendrait sa place.
    let entry = pointer_checked(app, &key).map_err(|e| {
        format!("La session de cette conversation ne se lit pas pour l'instant ({e}). Réessaie dans un instant.")
    })?;
    let provider_id = provider_in(entry.as_ref());
    let resume = entry.as_ref().and_then(remembered_session).map(|(id, fork)| {
        if fork {
            agents::Resume::Fork(id)
        } else {
            agents::Resume::Load(id)
        }
    });
    let provider = provider_for(app, &provider_id)?;

    // Our supervisor, wired into the session: the agent sees the real state of
    // the services there and can act on them.
    let mcp_url = app.state::<crate::mcp::McpServer>().url_for(project_id, conversation);
    let mut mcp = vec![agents::McpServer {
        name: crate::mcpconf::OURS.to_string(),
        transport: agents::McpTransport::Http { url: mcp_url, headers: vec![] },
    }];
    // Et ce que le projet ajoute par-dessus — **jamais à la place du nôtre** :
    // un homonyme remplacerait l'atelier, celui qui rend vraie la règle « rien
    // ne tourne hors d'ici ».
    mcp.extend(
        crate::mcpconf::acp_servers(&app.state::<crate::projects::SharedStore>(), project_id)
            .iter()
            .filter_map(agents::acp::mcp_from_json)
            .filter(|s| s.name != crate::mcpconf::OURS),
    );

    let epoch = NEXT_EPOCH.fetch_add(1, Ordering::SeqCst);
    let turn_text = Arc::new(Mutex::new(String::new()));
    let host = Arc::new(AppHost {
        app: app.clone(),
        project_id: project_id.to_string(),
        // The bare id, not the composite key: that's the one the interface
        // listens on.
        conversation: conversation.to_string(),
        root: root.clone(),
        turn_text: turn_text.clone(),
        epoch,
        provider: provider_id.clone(),
    });
    let trusted = host.trusted();

    /*
     * **Le modèle choisi hier est encore le modèle choisi.** La reprise rend la
     * mémoire du fil, pas ses réglages : on repose ce qui avait été posé, le
     * modèle d'abord. Un réglage refusé n'empêche pas d'ouvrir — c'est la
     * réponse de l'agent qu'on affiche, jamais notre souvenir.
     */
    let started: Started = provider.start(
        agents::Start {
            cwd: cwd.clone(),
            root: root.clone(),
            resume,
            mcp,
            config: remembered_config(app, &key),
            trusted,
        },
        host,
    )?;

    let dir = crate::sessions::relative(Path::new(&root), Path::new(&cwd)).unwrap_or_default();
    let session_id = started.session.session_id();
    let config = offered(app, &provider_id, started.config.clone());

    // `epoch` voyage avec le reste : c'est par là que l'interface apprend quel
    // processus est le sien, et le perdant de la course lui rend celui du
    // gagnant — donc les deux fenêtres retiennent le même.
    let info = json!({
        "provider": provider_id,
        "sessionId": session_id,
        "resumed": started.resumed,
        "interrupted": started.interrupted,
        "epoch": epoch,
        "dir": dir,
        "config": config,
        "commands": started.commands,
        "steer": started.steer,
    });
    let agent = Agent {
        session: started.session,
        provider: provider_id,
        turn_text,
        cwd: cwd.clone(),
        project_id: project_id.to_string(),
        info: info.clone(),
    };

    // Nobody held the lock during the boot, so someone else may have booted the
    // same conversation meanwhile. Whoever arrives second gives way and kills
    // its own: two agents on one session would each answer half the messages.
    {
        let mut guard = held(&state.0);
        if let Some(other) = guard.get(&key) {
            if other.session.alive() && other.cwd == cwd {
                other.session.touch();
                let theirs = other.info.clone();
                agent.session.kill();
                return Ok(theirs);
            }
            let stale = guard.remove(&key).unwrap();
            stale.session.kill();
        }
        held(&CURRENT)
            .get_or_insert_with(HashMap::new)
            .insert(key.clone(), epoch);
        guard.insert(key.clone(), agent);
        // Annoncé **sous le verrou** : un réglage posé sur cet agent s'écrit
        // sous le même verrou, donc son annonce ne peut que suivre celle-ci.
        announce_config(app, conversation, Some(&config));
    }

    // **Seul le gagnant écrit et annonce** : le perdant laisserait au pointeur
    // la session qu'il vient de tuer.
    remember_session(app, &key, &session_id, kind, Some(&dir));

    // Un de plus : c'est le moment de regarder combien il y en a.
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
/// - **une ligne reçue** — `heard`, que la session marque à chaque message de
///   l'agent, notifications comprises ;
/// - **une de nos attentes en cours** — un `run_start` avec `wait`. Là l'agent
///   est muet *parce qu'il nous attend* : la sortie de la commande passe par le
///   serveur MCP, pas par ce tuyau, et une publication de quarante minutes ne
///   fait pas bouger `heard` d'un pouce. Sans cette seconde lecture, on
///   déclarerait perdu le tour le plus vivant qui soit.
///
/// Le silence se mesure donc à partir du plus récent des deux. `Disconnected`
/// ressort tel quel : l'émetteur disparu, plus rien n'arrivera jamais, et
/// attendre une demi-heure de plus pour le dire ne l'apprendrait à personne.
/// Le seuil est un argument et non `MUTE` en dur : une demi-heure ne se teste
/// pas, et c'est justement la reprise du compte qui demandait un test.
fn wait_turn<T>(
    rx: &Receiver<T>,
    heard: impl Fn() -> i64,
    project_id: &str,
    conversation: &str,
    limit: Duration,
) -> Result<T, RecvTimeoutError> {
    let mute = limit.as_millis() as i64;
    let mut wait = limit;
    loop {
        match rx.recv_timeout(wait) {
            Err(RecvTimeoutError::Timeout) => {
                let heard = if crate::runs::still_waiting(project_id, conversation) {
                    ticks()
                } else {
                    heard()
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

/// Ce que l'agent doit savoir d'un message venu du téléphone.
const PHONE: &str = "L'humain t'écrit depuis son téléphone, pas depuis ce poste : il ne voit ni l'écran du PC ni l'aperçu, ne peut ni lancer une commande ni ouvrir un fichier lui-même, et te lit sur un petit écran. Réponds court, sans grand tableau, et ne lui demande pas de regarder quelque chose sur le PC.";
/// Ce que l'agent doit savoir d'un message déposé par l'assistant vocal (le
/// connecteur `supabase/functions/voice`) : pas une dictée, une reformulation.
/// Dans la situation, pas dans le message, pour la même raison que `PHONE`.
const VOICE: &str = "Ce message a été reformulé par l'assistant vocal à partir d'une conversation orale ; les noms propres peuvent être approximatifs.";

/// La session d'un fil, **rallumée s'il le faut**.
///
/// Depuis que `reclaim` recycle les agents oubliés, « aucune session ouverte »
/// n'est plus le signe qu'on a raté quelque chose : c'est l'état ordinaire d'un
/// fil auquel on n'a pas parlé depuis vingt minutes. On rallume, et le geste
/// part ensuite comme si de rien n'était. Dans `spawn_blocking` : rallumer,
/// c'est lancer un processus et recharger une session, plusieurs secondes.
async fn live_session(
    app: &AppHandle,
    state: &AcpState,
    project_id: &str,
    conversation: &str,
) -> Result<Arc<dyn Session>, String> {
    let key = format!("{project_id}/{conversation}");
    if !held(&state.0).contains_key(&key) {
        let app = app.clone();
        let pid = project_id.to_string();
        let conv = conversation.to_string();
        tauri::async_runtime::spawn_blocking(move || reboot(&app, &pid, &conv))
            .await
            .map_err(|e| format!("réouverture interrompue : {e}"))??;
    }
    session_in(state, &key)
}

/// La session ouverte d'un fil, sans rien rallumer.
fn session_in(state: &AcpState, key: &str) -> Result<Arc<dyn Session>, String> {
    held(&state.0)
        .get(key)
        .map(|a| a.session.clone())
        .ok_or_else(|| "aucune session ouverte pour cette conversation".to_string())
}

/// **`async` is mandatory.** The situation we put at the head of a turn queries
/// the real state of the services, so it opens one connection per port. Built
/// on the main thread, every message sent froze the interface.
///
/// `bare` sends the text **naked**, with no situation in front. A command isn't
/// a message to the model: it's an instruction to the harness, and the harness
/// only recognises it if it **starts** the message. It's the **client** that
/// decides: it alone knows what the agent announced. See `src/lib/commands.ts`.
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
        // Le fil, pas seulement le projet : c'est lui qui porte le cap.
        let conv = conversation.clone();
        tauri::async_runtime::spawn_blocking(move || crate::situation::build(&app, &pid, &conv))
            .await
            .map_err(|e| format!("situation interrompue : {e}"))?
    };
    // **D'où l'humain écrit**, quand ce n'est pas d'ici. Dans la situation et
    // pas dans son message : le fil garde ce qu'il a tapé, tel quel.
    let head = match origin.as_deref() {
        _ if bare => head,
        Some("phone") => format!("{head}\n\n{PHONE}"),
        Some("voice") => format!("{head}\n\n{PHONE}\n\n{VOICE}"),
        _ => head,
    };

    let session = live_session(&app, &state, &project_id, &conversation).await?;
    reassert_pointer(&app, &key, &session.session_id());

    // New turn, new text.
    let turn_text = held(&state.0)
        .get(&key)
        .map(|a| a.turn_text.clone())
        .ok_or("aucune session ouverte pour cette conversation")?;
    held(&turn_text).clear();

    // The situation goes out **at the head of every turn**, never in the system
    // prompt: it must be fresh. **Sauf quand il n'y a pas de situation** : avec
    // `bare`, ce qui part doit partir tel quel, au premier caractère près — une
    // commande qui n'est plus en tête n'est plus une commande.
    let context = (!bare).then_some(head);
    let rx = session.prompt(context.as_deref(), &text)?;

    // Le départ du tour, diffusé à toutes les fenêtres comme sa fin l'est
    // déjà. Compté avant d'être annoncé : une fenêtre qui demande
    // `acp_turning` entre les deux doit déjà le trouver.
    turn_began(&conversation);
    let _ = app.emit("acp://turn-start", json!({ "conversation": conversation }));

    // A turn can last minutes: we don't block the command.
    let convo = conversation.clone();
    let pid = project_id.clone();
    std::thread::spawn(move || {
        let heard = {
            let session = session.clone();
            move || session.last_heard()
        };
        let outcome = wait_turn(&rx, heard, &pid, &convo, MUTE);
        let said = held(&turn_text).clone();
        let payload = match outcome {
            Ok(Ok(done)) => json!({
                "ok": true,
                "stopReason": done.stop_reason,
                "usage": done.usage,
                "text": said
            }),
            Ok(Err(e)) => json!({ "ok": false, "error": e, "text": said }),
            Err(RecvTimeoutError::Disconnected) => {
                json!({ "ok": false, "error": "l'agent s'est arrêté", "text": said })
            }
            Err(RecvTimeoutError::Timeout) => {
                // L'attente est finie : la session ne doit plus se croire
                // occupée par ce tour, sans quoi elle ne serait jamais recyclée.
                session.forget_turn();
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
        let _ = app.emit("acp://turn-end", json!({ "conversation": convo, "turn": payload }));
    });

    Ok(())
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
    let session = session_in(&state, &format!("{project_id}/{conversation}"))?;
    let result = match action.as_str() {
        "accept" => json!({ "action": "accept", "content": content.unwrap_or(json!({})) }),
        "decline" => json!({ "action": "decline" }),
        _ => json!({ "action": "cancel" }),
    };
    session.answer_elicitation(request_id, result)?;
    let _ = app.emit(
        "acp://elicitation-done",
        json!({ "conversation": conversation, "requestId": request_id }),
    );
    Ok(())
}

/// La réponse de l'humain à une demande de permission.
///
/// **`async`, et ce mot est le correctif d'un gel** : une commande synchrone
/// s'exécute sur le fil de l'interface. Et le verrou est rendu **avant**
/// l'envoi : une conversation n'a aucune raison de faire patienter les autres.
#[tauri::command]
pub async fn acp_respond_permission(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    request_id: i64,
    option_id: Option<String>,
) -> Result<(), String> {
    let session = session_in(&state, &format!("{project_id}/{conversation}"))?;
    session.answer_permission(request_id, option_id.as_deref())?;
    // **Répondue, et c'est dit à tout le monde** : la réponse peut venir d'une
    // autre vue du fil, ou du téléphone.
    let _ = app.emit(
        "acp://permission-done",
        json!({ "conversation": conversation, "requestId": request_id }),
    );
    Ok(())
}

/// Slips a message **into the running turn**, between two tool calls, instead
/// of stacking a second turn behind it. If the turn has just ended, the
/// session answers `promptRequired` rather than starting a ghost turn behind
/// our back, and the caller sends it normally.
///
/// Returns `{ outcome: "injected" | "promptRequired" }` — the caller decides.
#[tauri::command]
pub async fn acp_steer(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
    text: String,
) -> Result<Value, String> {
    let session = session_in(&state, &format!("{project_id}/{conversation}"))?;
    let steered = tauri::async_runtime::spawn_blocking(move || session.steer(&text))
        .await
        .map_err(|e| format!("glissement interrompu : {e}"))??;
    Ok(json!({ "outcome": steered }))
}

/// Changes a session option: the model, the effort, the mode.
///
/// **`async` is mandatory**: this is a request to the agent, we wait for its
/// answer. It returns the up-to-date list — the agent decides what is
/// available, not us.
///
/// **Un modèle d'un autre fournisseur change de fournisseur.** Le sélecteur
/// montre les modèles de tous (`codex:…`) ; en choisir un ferme la session et
/// rouvre le fil chez l'autre, sur une session neuve — une mémoire de Claude ne
/// se lit pas chez Codex, et l'inverse non plus.
///
/// **Ce qui est choisi ici est retenu**, à côté de l'identifiant de session : le
/// réglage vit dans le processus de l'agent, et ce processus meurt à chaque
/// fermeture.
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
    let current = held(&state.0)
        .get(&key)
        .map(|a| a.provider.clone())
        .unwrap_or_else(|| provider_in(pointer(&app, &key).as_ref()));

    if config_id == "model" {
        if let Some((provider, model)) = agents::catalog::parse(&value, &[CLAUDE, CODEX]) {
            if provider != current {
                log::info!("[acp] `{key}` passe de {current} à {provider} ({model})");
                if let Some(agent) = held(&state.0).remove(&key) {
                    agent.session.kill();
                }
                switch_provider(&app, &key, provider, model);
                let app2 = app.clone();
                let (pid, conv) = (project_id.clone(), conversation.clone());
                let info = tauri::async_runtime::spawn_blocking(move || reboot(&app2, &pid, &conv))
                    .await
                    .map_err(|e| format!("réouverture interrompue : {e}"))??;
                // L'interface relit tout : un autre fournisseur, c'est une autre
                // session — et d'autres efforts.
                let _ = app.emit("acp://switched", json!({ "conversation": conversation, "info": info }));
                return Ok(json!({ "configOptions": info.get("config").cloned().unwrap_or(Value::Null), "switched": info }));
            }
        }
    }

    let session = live_session(&app, &state, &project_id, &conversation).await?;
    let (id, v) = (config_id.clone(), value.clone());
    let options = tauri::async_runtime::spawn_blocking(move || session.set_config(&id, &v))
        .await
        .map_err(|e| format!("réglage interrompu : {e}"))??;
    // Après la réponse, jamais avant : un réglage que l'agent refuse n'est pas
    // un réglage, et le retenir le ferait revenir à chaque ouverture.
    remember_config(&app, &key, &config_id, &value);
    let options = offered(&app, &current, options);
    refresh_info(&app, &key, Some(&options));
    announce_config(&app, &conversation, Some(&options));
    Ok(json!({ "configOptions": options }))
}

/// Coupe le tour — **et laisse d'abord parler ce qui attendait**.
///
/// Le moteur abandonne ses appels d'outils en cours dès qu'il reçoit
/// l'annulation, et fabrique à leur place une erreur à lui. Pour un
/// `run_start` en attente, c'est la pire des réponses — l'agent croit que rien
/// n'a été lancé pendant qu'une publication va jusqu'au bout. Alors on coupe
/// **les attentes** d'abord, elles rendent leur identifiant et leur « en
/// cours », et l'annulation ne part qu'ensuite, une demi-seconde plus tard :
/// le temps que leur réponse traverse le serveur MCP et soit rangée par le
/// moteur. Ce qu'on ne fait pas : tuer la commande. Pour ça il y a le bouton
/// d'arrêt.
#[tauri::command]
pub fn acp_cancel(
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
) -> Result<(), String> {
    let session = session_in(&state, &format!("{project_id}/{conversation}"))?;
    let cut = crate::runs::cut_waits(&project_id, &conversation);
    log::info!("[acp] annulation de {conversation} : {cut} attente(s) coupée(s)");
    if cut == 0 {
        return session.cancel();
    }
    std::thread::spawn(move || {
        let start = std::time::Instant::now();
        while crate::runs::still_waiting(&project_id, &conversation)
            && start.elapsed() < Duration::from_millis(500)
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(500));
        if let Err(e) = session.cancel() {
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
        agent.session.kill();
    }
}

/// Attaches a conversation to an **already existing** session.
///
/// We only write the pointer: the next start reloads it and the agent finds
/// all its context. Seul le sélecteur de reprise s'en sert, et il ne montre
/// que des sessions Claude : le pointeur repasse donc chez Claude.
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
        agent.session.kill();
    }
    {
        let _one = held(&POINTERS);
        edit_pointers(&app, &key, |obj| {
            if let Some(entry) = obj.get_mut(&key).and_then(Value::as_object_mut) {
                entry.remove("provider");
                entry.remove("config");
            }
        });
    }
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
        agent.session.kill();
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
/// The child takes the parent's history and gets **its own id** — two memories
/// from here on, neither writing into the other's. **Nothing runs here**: we
/// write a pointer and return; `boot` does the branching, in the child's own
/// process, **chez le même fournisseur que le parent**.
pub fn fork_session(
    app: &AppHandle,
    project_id: &str,
    parent: &str,
    child: &str,
) -> Result<String, String> {
    let state = app.state::<AcpState>();
    let (session_id, provider) = {
        let guard = held(&state.0);
        guard
            .get(&format!("{project_id}/{parent}"))
            .map(|a| (a.session.session_id(), a.provider.clone()))
            .ok_or("the conversation being forked has no agent open")?
    };
    if session_id.is_empty() {
        return Err("the conversation being forked has no session yet".into());
    }

    let key = format!("{project_id}/{child}");
    remember_fork(app, &key, &session_id);
    if provider != CLAUDE {
        let _one = held(&POINTERS);
        edit_pointers(app, &key, |obj| {
            if let Some(entry) = obj.get_mut(&key).and_then(Value::as_object_mut) {
                entry.insert("provider".into(), json!(provider));
            }
        });
    }
    Ok(session_id)
}

/// Starting over on a conversation.
///
/// The adapter doesn't understand `/clear` — to it that's text. So the real
/// equivalent is **a new session**: we kill the agent and forget its id, and
/// the next start will open a fresh one instead of reloading the old.
#[tauri::command]
pub fn acp_reset(
    app: AppHandle,
    state: tauri::State<'_, AcpState>,
    project_id: String,
    conversation: String,
) {
    let key = format!("{project_id}/{conversation}");
    if let Some(agent) = held(&state.0).remove(&key) {
        agent.session.kill();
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
    for (_, agent) in held(&state.0).drain() {
        agent.session.kill_now();
    }
}

/// Killing the process isn't enough: on Windows children outlive the parent.
/// The Node agent starts subprocesses of its own — without this we accumulate
/// orphans (we counted nine).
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
        let heard = touched.clone();
        let out = wait_turn(&rx, move || heard.load(Ordering::Relaxed), "p", "c", Duration::from_millis(100));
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
        let out = wait_turn(&rx, move || touched.load(Ordering::Relaxed), "p", "c", Duration::from_millis(50));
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
