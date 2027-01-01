//! The local MCP server: what the agent may know and may do.
//!
//! Charter, invariant 6 — **nothing runs outside a workshop**. The agent
//! doesn't start a server in a shell: it goes through here, and in exchange it
//! gets something a shell would never give it — the **truth** about what is
//! running.
//!
//! HTTP transport on the loopback, one authority, no extra process. The URL
//! carries a random token identifying the project: a session only has access to
//! the services of its own.
//!
//! Every call goes through a permission request on the agent side — so
//! through the interface, so through the human. We never decide in their place.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::projects::SharedStore;
use crate::services::{self, Supervisor};
use crate::held::held;

/// Who an MCP session belongs to: a project, and the conversation it speaks
/// from.
/// parle.
///
/// The conversation matters: a tool that asks a question must make it appear
/// **where it was asked**, not in some random column.
#[derive(Clone)]
pub struct Caller {
    pub project_id: String,
    pub conversation: String,
}

pub struct McpServer {
    pub port: u16,
    /// token -> caller
    tokens: Mutex<HashMap<String, Caller>>,
    /// Questions in flight: id -> where the answer comes back.
    asks: Mutex<HashMap<u64, Pending>>,
    /// Les questions dont la réponse se range ici, qu'un agent l'attende ou non.
    verdicts: Mutex<HashMap<u64, Verdict>>,
    next_ask: std::sync::atomic::AtomicU64,
}

/// Une attente en cours : où rendre la réponse, et — pour une question posée
/// à l'humain — la conversation qui l'a posée (`release_turn`).
struct Pending {
    conversation: Option<String>,
    tx: std::sync::mpsc::SyncSender<String>,
}

/// Ce que devient la réponse à une question, hors de l'agent qui l'a posée.
enum Verdict {
    /// Oui (le premier choix) accepte cette version d'une fiche d'agent.
    Approve { project: String, card: String, print: String, background: bool },
    /// Un avis : le fermer suffit.
    Nothing,
}

/// Une question sans personne au bout : sa réponse part en message dans le fil.
pub fn ask_open(app: &AppHandle, conversation: &str, question: &str, options: &[&str]) -> u64 {
    let id = app.state::<McpServer>().next_ask.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let options: Vec<Value> = options.iter().map(|o| json!({ "label": o })).collect();
    let _ = app.emit(
        "agent://ask",
        json!({ "conversation": conversation, "askId": id, "question": question, "options": options, "plan": null, "push": null }),
    );
    id
}

/// La réponse à cette question ne réveille personne.
pub fn swallow(app: &AppHandle, id: u64) {
    held(&app.state::<McpServer>().verdicts).insert(id, Verdict::Nothing);
}

/// Ouvre une attente que l'interface comblera par `mcp_reply`.
pub fn expect_reply(app: &AppHandle) -> (u64, std::sync::mpsc::Receiver<String>) {
    let server = app.state::<McpServer>();
    let id = server.next_ask.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    held(&server.asks).insert(id, Pending { conversation: None, tx });
    (id, rx)
}

/// On n'attend plus : une réponse tardive ne trouvera personne.
pub fn forget_reply(app: &AppHandle, id: u64) {
    held(&app.state::<McpServer>().asks).remove(&id);
}

impl McpServer {
    /// Returns the conversation's URL, creating its token if needed.
    pub fn url_for(&self, project_id: &str, conversation: &str) -> String {
        let mut tokens = held(&self.tokens);
        if let Some((token, _)) = tokens
            .iter()
            .find(|(_, c)| c.project_id == project_id && c.conversation == conversation)
        {
            return format!("http://127.0.0.1:{}/mcp/{token}", self.port);
        }
        let token = new_token();
        tokens.insert(
            token.clone(),
            Caller {
                project_id: project_id.to_string(),
                conversation: conversation.to_string(),
            },
        );
        let url = format!("http://127.0.0.1:{}/mcp/{token}", self.port);
        // Pour les bancs d'essai (`browser.e2e.cjs`), qui appellent les outils
        // comme un agent. Absent de la version publiée : cette adresse est une clé.
        #[cfg(debug_assertions)]
        if let Ok(file) = std::env::var("BV_MCP_URL_FILE") {
            let _ = std::fs::write(file, &url);
        }
        url
    }

    fn caller_of(&self, token: &str) -> Option<Caller> {
        held(&self.tokens).get(token).cloned()
    }

    /// Drops off a question's answer. Says whether anyone was still waiting:
    /// the question may have expired while we were thinking, and then it's up
    /// to the caller to carry the answer some other way.
    pub fn answer(&self, ask_id: u64, text: String) -> bool {
        match held(&self.asks).remove(&ask_id) {
            Some(p) => p.tx.send(text).is_ok(),
            None => false,
        }
    }

    /// **Le tour de cette conversation est fini : ses questions n'ont plus
    /// personne au bout du fil.** Un tour finit pendant une attente quand le
    /// moteur coupe l'appel de son côté, ou qu'on l'arrête. Sans ce ménage, la
    /// question restait dans la table : la réponse de l'humain y était « bien
    /// remise » à un fil que plus rien n'écoutait, et se perdait. Retirée, elle
    /// fait dire `false` à `answer`, et l'interface l'envoie en message.
    pub fn release_turn(&self, conversation: &str) {
        // Rendre l'émetteur réveille l'attente (`Disconnected`).
        held(&self.asks).retain(|_, p| p.conversation.as_deref() != Some(conversation));
    }
}

/// Un jeton imprévisible, tiré du générateur du système.
///
/// **La boucle locale n'est pas une clôture**, et c'était l'erreur de la
/// recette précédente : un FNV du nom du projet mêlé à l'horloge. Aussi long à
/// lire, et devinable par qui sait quel projet est ouvert et à quelle seconde
/// la conversation a commencé. Or n'importe quelle page web ouverte dans
/// n'importe quel navigateur de la machine peut poster sur `127.0.0.1` — le
/// port éphémère se balaie, il n'y en a que quelques dizaines de milliers.
///
/// Seize octets du système d'exploitation : l'énumération n'a plus d'objet.
fn new_token() -> String {
    let mut bytes = [0u8; 16];
    // Sans entropie, on ne sait pas fermer la porte — et on préfère ne pas
    // ouvrir du tout plutôt que d'ouvrir avec une serrure en carton.
    getrandom::fill(&mut bytes).expect("le générateur d'aléa du système est indisponible");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Le type de contenu annoncé est-il de ceux qu'on accepte ici ?
///
/// Second tour de clé, jamais la serrure. Ce qu'il apporte est étroit mais
/// gratuit : un navigateur ne peut envoyer `application/json` à une autre
/// origine sans un pré-vol, auquel nous ne répondons pas — le JSON-RPC devient
/// donc hors de portée d'une page, jeton ou pas.
fn content_type_is(request: &tiny_http::Request, allowed: &[&str]) -> bool {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Content-Type"))
        .is_some_and(|h| {
            let value = h.value.as_str().to_ascii_lowercase();
            let mime = value.split(';').next().unwrap_or("").trim();
            allowed.contains(&mime)
        })
}

/// Combien de temps on laisse à l'atelier pour prendre un lancement.
///
/// Deux secondes en tout : le temps d'un événement, d'un rendu React et d'une
/// écriture de fichier, pas plus. Trop court, on dirait « personne » à un écran
/// qui allait répondre ; trop long, on fait attendre l'agent — et l'humain
/// devant lui — sur une réponse qui sera négative.
const PICKUP_TRIES: u32 = 20;
const PICKUP_WAIT: std::time::Duration = std::time::Duration::from_millis(100);

/// Combien de tâches tournent ensemble. **Jumeau de `SLOTS`, dans
/// `src/windows/Workspace.tsx`** — les deux doivent dire le même nombre.
///
/// Deux exemplaires parce que les deux côtés doivent répondre séparément :
/// l'atelier tient les places pour de vrai, et lui seul peut lancer ; le
/// serveur, lui, doit pouvoir refuser **avant** d'attendre. Le laisser dans
/// l'ignorance était l'autre option, et c'est celle qu'on avait : il annonçait
/// « une exécution à la fois » quand l'atelier en tenait deux, et refusait donc
/// une place libre.
const SLOTS: usize = 2;

/// Starts the server and returns its state. Ephemeral port chosen by the
/// system.
pub fn start(app: AppHandle) -> Result<McpServer, String> {
    let server = crate::link::bind_http("serveur MCP impossible")?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or("adresse du serveur MCP illisible")?
        .port();

    log::info!("[mcp] listening on 127.0.0.1:{port}");

    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            // **One thread per request.** The loop is serial: a `service_start`
            // waiting six seconds for its verdict would block every other call.
            // An MCP request is short and rare, and the cost of a thread is
            // nothing next to that freeze.
            let app = app.clone();
            std::thread::spawn(move || serve(&app, request));
        }
    });

    Ok(McpServer {
        port,
        tokens: Mutex::new(HashMap::new()),
        asks: Mutex::new(HashMap::new()),
        verdicts: Mutex::new(HashMap::new()),
        next_ask: std::sync::atomic::AtomicU64::new(1),
    })
}

/// Ce que le client sait du serveur MCP : où il est. Le serveur lui-même tourne
/// dans le service.
pub fn stub(port: u16) -> McpServer {
    McpServer {
        port,
        tokens: Mutex::new(HashMap::new()),
        asks: Mutex::new(HashMap::new()),
        verdicts: Mutex::new(HashMap::new()),
        next_ask: std::sync::atomic::AtomicU64::new(1),
    }
}

/// “for 2 min”. A duration, not a timestamp: what you want to know about a held
/// resource is how long it has been held.
fn since_ms(stamp: i64) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let s = ((now - stamp) / 1000).max(0);
    if s < 90 {
        format!("{s} s")
    } else {
        format!("{} min", s / 60)
    }
}

/// Le segment qui suit un préfixe de chemin : `/hook/abcd?x=1` → `abcd`.
///
/// Rend une chaîne vide plutôt que rien quand il manque : un laissez-passer
/// absent et un laissez-passer faux se refusent exactement pareil, et les
/// distinguer ne servirait qu'à celui qui cherche.
fn after<'a>(url: &'a str, prefix: &str) -> &'a str {
    url.strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('/'))
        .and_then(|rest| rest.split(['/', '?']).next())
        .unwrap_or("")
}

fn serve(app: &AppHandle, mut request: tiny_http::Request) {
        {
            // The agent also opens a GET stream for messages coming out of the
            // server. We emit none: we say so plainly.
            if request.method() != &tiny_http::Method::Post {
                let _ = request.respond(tiny_http::Response::empty(405));
                return;
            }

            let url = request.url().to_string();

            // **Le jeton vaut pour tout, pas seulement pour agir.**
            //
            // Il n'était réclamé qu'à `tools/call` : `initialize`, `ping` et
            // `tools/list` répondaient à qui frappait. Ça ne donnait rien à
            // faire, mais ça donnait à lire — la liste des outils d'un projet,
            // c'est-à-dire l'inventaire de ce qu'il y aurait à obtenir. Une
            // porte s'ouvre ou ne s'ouvre pas ; elle ne s'entrouvre pas pour
            // les questions.
            let Some(caller) = app
                .state::<McpServer>()
                .caller_of(after(&url, "/mcp"))
            else {
                log::warn!("[mcp] jeton de session inconnu — requête ignorée");
                let _ = request.respond(tiny_http::Response::empty(404));
                return;
            };

            // Le JSON-RPC parle JSON. L'exiger met l'endroit hors de portée
            // d'une page web : elle ne peut pas poser ce type sur une autre
            // origine sans un pré-vol, et nous ne répondons à aucun.
            if !content_type_is(&request, &["application/json"]) {
                log::warn!("[mcp] type de contenu refusé sur /mcp");
                let _ = request.respond(tiny_http::Response::empty(415));
                return;
            }

            let mut body = String::new();
            if std::io::Read::read_to_string(&mut request.as_reader(), &mut body).is_err() {
                let _ = request.respond(tiny_http::Response::empty(400));
                return;
            }

            let Ok(msg) = serde_json::from_str::<Value>(&body) else {
                let _ = request.respond(tiny_http::Response::empty(400));
                return;
            };

            // A notification: nothing to answer.
            let Some(id) = msg.get("id").cloned() else {
                let _ = request.respond(tiny_http::Response::empty(202));
                return;
            };

            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let params = msg.get("params").cloned().unwrap_or(Value::Null);

            let payload = match dispatch(app, &caller, method, params) {
                Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                Err(message) => json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": -32000, "message": message }
                }),
            };

            let response = tiny_http::Response::from_string(payload.to_string()).with_header(
                tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                    .expect("valid header"),
            );
            let _ = request.respond(response);
        }
}

/// Does the project open its tasks to the agent?
///
/// **Off by default, and that's a deliberate gentle transition.** A
/// conversation stays a conversation: you talk, the agent does, and the result
/// is in the thread — not filed in a workshop nobody asked for. Tasks are one
/// more commitment, turned on when wanted.
///
/// It only cuts what the agent can undertake **of its own accord**. Everything
/// starting from the interface — running a task from the board, resolving
/// captures from the preview — keeps working: the human decides, and nobody
/// needs a tool for that.
pub fn tasks_enabled(app: &AppHandle, project_id: &str) -> bool {
    matches!(level(app, project_id).as_str(), "on" | "fork")
}

/// May the agent open a conversation **beside** this one?
///
/// **Same answer as for tasks, since the third notch was removed.** It used to
/// be its own step, on the grounds that a fork spends a whole agent process and
/// produces work nobody is watching. Two things settled it.
///
/// The notch asked a question nobody could answer. To choose between “tasks”
/// and “tasks and parallel conversations”, you had to already know how the two
/// differ in cost — and nothing on the screen said. A choice that can only be
/// made by someone who has read the source isn't a choice.
///
/// And it bought almost nothing: `fork` was called **4 times** across every
/// project on this machine, over four months, against 44 for `task_create`.
///
/// The value `"fork"` is still honoured on the way in: projects already set to
/// the third notch keep working, and nobody has to be migrated.
pub fn forks_enabled(app: &AppHandle, project_id: &str) -> bool {
    tasks_enabled(app, project_id)
}

/// How much of the workshop this project opens to its agent. Empty = nothing,
/// and that's what a project says when it has never been asked.
fn level(app: &AppHandle, project_id: &str) -> String {
    let store = app.state::<crate::projects::SharedStore>();
    crate::settings::settings_read(store, project_id.to_string())
        .get("tasks")
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

/// Is this project linked to Slack? The interface writes `slack = on` in its
/// settings when the link is made (`Account.tsx`), and removes it with the link.
fn slack_enabled(app: &AppHandle, project_id: &str) -> bool {
    let store = app.state::<crate::projects::SharedStore>();
    crate::settings::settings_read(store, project_id.to_string())
        .get("slack")
        .is_some_and(|v| v.trim() == "on")
}

/// Le projet peut-il déclarer des process ? (`process::enabled`)
pub fn processes_enabled(app: &AppHandle, project_id: &str) -> bool {
    let store = app.state::<SharedStore>();
    crate::projects::root_of(&store, project_id).is_ok_and(|root| crate::process::enabled(&root))
}

fn tools(
    with_tasks: bool,
    with_forks: bool,
    with_deploys: bool,
    with_slack: bool,
    with_processes: bool,
    chief: bool,
) -> Value {
    let all = all_tools();
    let Some(list) = all.as_array() else {
        return all;
    };
    // We remove them from the list rather than refuse them at call time: a tool
    // announced then refused costs a turn and some trust.
    json!(list
        .iter()
        .filter(|t| {
            match t.get("name").and_then(Value::as_str).unwrap_or("") {
                // The five task tools share the same prefix.
                n if n.starts_with("task") => with_tasks,
                // Un chef de chantier ouvre ses sous-tâches par `chantier_open`,
                // qui les rattache ; un fork lui échapperait.
                "fork" => with_forks && !chief,
                n if n.starts_with("chantier") => chief,
                n if n.starts_with("deploy") => with_deploys,
                "slack_reply" => with_slack,
                n if n.starts_with("process") => with_processes,
                "conversation_start" | "conversation_done" => false,
                n if n.starts_with("agent") => !chief,
                n if n.starts_with("browser") => crate::cdp::available(),
                _ => true,
            }
        })
        .cloned()
        .collect::<Vec<_>>())
}

fn all_tools() -> Value {
    // Le même paramètre pour tous les outils du navigateur.
    let identity = json!({ "type": "string", "description": "l'identité (une session à part : « Admin », « Office »…) dont prendre la page ; la situation les liste. Reste valable ensuite. Vide au départ : celle par défaut. Un profil temporaire se prend par son identifiant. Chacune garde sa page : passer de l'une à l'autre ne perd rien" });
    json!([
        {
            "name": "services_list",
            "description": "Liste les services déclarés du projet et leur état RÉEL. Champ `ready` à trois valeurs : true = le port répond, le service est utilisable ; false = lancé mais le port ne répond pas encore, c'est le boot ; null = indéterminable, aucun port déclaré ni détecté, on ne prétend pas savoir. Champ `url` = l'adresse à laquelle joindre le service, null si aucun port n'est connu — ne la déduis pas toi-même. À utiliser avant toute supposition sur ce qui tourne.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "service_start",
            "description": "Lance une chose déclarée, par son identifiant — un SERVICE (tourne jusqu'à ce qu'on l'arrête) ou une COMMANDE déclarée (build, test, installation : elle finit, et son code de sortie est le résultat). C'est aussi ainsi qu'on demande un build. À ne pas confondre avec les tâches du projet, qui sont des unités de travail et passent par les outils task_* : ici on lance, là on suit un travail. Ne jamais lancer ça par un shell : cette commande est la seule qui sache ce qui tourne déjà et quelles ressources sont prises. Elle peut répondre qu'une autre chose retient un verrou — alors RIEN n'a été lancé, et il faut attendre ou arrêter ce qui bloque. Avec `wait: true`, rend la main sur un VERDICT plutôt que tout de suite ; c'est le défaut pour une tâche, dont le résultat est tout l'intérêt.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "identifiant du service" },
                    "wait": { "type": "boolean", "description": "attendre le verdict au lieu de rendre la main aussitôt ; vrai par défaut pour une tâche, faux pour un service" },
                    "timeoutMs": { "type": "number", "description": "délai maximum d'attente, 60000 par défaut" }
                },
                "required": ["id"], "additionalProperties": false
            }
        },
        {
            "name": "run_start",
            "description": "Lance une commande longue que l'ATELIER possède et affiche — installation de dépendances, build ponctuel, publication, migration. À utiliser dès qu'une commande shell dure plus de quelques secondes : lancée par toi, elle est invisible (l'appel d'outil se termine avant elle, et l'humain lit « terminé » alors que rien n'est fini) ; lancée par ici, elle apparaît dans le fil, dans le bandeau au-dessus du champ de saisie et dans la barre du bas, avec sa sortie en direct et un bouton pour l'arrêter. Deux façons de s'en servir : `wait: true` quand le RÉSULTAT COMMANDE LA SUITE — tu récupères le code de sortie et, s'il a échoué, les dernières lignes ; sinon on te rend la main tout de suite, et la fin viendra te trouver. Pour ce qui est DÉCLARÉ dans le projet, utilise `service_start` — lui seul connaît les verrous.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "ce qu'on lira sur l'onglet — trois mots, pas la ligne de commande" },
                    "command": { "type": "string", "description": "la commande, telle qu'on la taperait" },
                    "dir": { "type": "string", "description": "dossier de lancement, relatif à la racine ; vide = la racine" },
                    "wait": { "type": "boolean", "description": "attendre le verdict au lieu de rendre la main. Mets-le à vrai dès que tu dois enchaîner sur le résultat : un tour qui se termine ne peut plus rien apprendre, et personne ne te réveillera. Faux par défaut — tu es alors prévenu de la fin si ton tour dure encore, et la situation te le rappellera au tour suivant sinon. Attendre ne rend pas la commande fragile : si ton tour est interrompu, l'attente s'arrête et la commande continue — tu récupères l'identifiant et l'état « en cours ». N'annonce jamais un lancement échoué sur une interruption, et ne relance rien : seul `service_stop` (ou le bouton d'arrêt) tue une commande." },
                    "timeoutMs": { "type": "number", "description": "délai maximum d'attente, 600000 par défaut et par plafond. Le dépasser n'est pas une erreur : la commande continue, son identifiant reste bon, et sa fin te sera annoncée puisque tu ne l'as pas obtenue." }
                },
                "required": ["command"], "additionalProperties": false
            }
        },
        {
            "name": "worktrees_list",
            "description": "Les worktrees du projet : chemin, branche, fichiers modifiés, commits non poussés, et ceux qui ne sont pas à leur place.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "worktree_create",
            "description": "Crée un worktree à sa place dans le projet, sur une branche du même nom, et rend son chemin. Toujours par ici plutôt que `git worktree add` ou l'outil du moteur, qui le posent ailleurs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "nom du dossier et de la branche : lettres sans accent, chiffres, tirets" },
                    "from": { "type": "string", "description": "branche ou commit de départ ; vide = celui du dépôt" },
                    "repo": { "type": "string", "description": "le dépôt, si le projet en a plusieurs" }
                },
                "required": ["name"], "additionalProperties": false
            }
        },
        {
            "name": "service_stop",
            "description": "Arrête un service et tout son arbre de processus.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"], "additionalProperties": false
            }
        },
        {
            "name": "service_restart",
            "description": "Arrête puis relance un service, et ATTEND qu'il réponde. Le verdict te dit s'il est prêt et à quelle adresse — inutile de sonder ensuite : juste après un redémarrage, service_logs ne rend que le préambule du démarrage. Mets `wait: false` seulement si tu ne comptes pas t'en servir dans ce tour.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "wait": { "type": "boolean", "description": "attendre qu'il soit prêt ; vrai par défaut" },
                    "timeoutMs": { "type": "number", "description": "délai maximum d'attente, 60000 par défaut" }
                },
                "required": ["id"], "additionalProperties": false
            }
        },
        // **`ask` n'est plus annoncé.** Zéro appel sur 93 460 réponses d'agent,
        // mesurées sur cinq projets et quatre mois. Un outil que personne
        // n'appelle ne coûte pas rien : sa description part dans le préfixe de
        // chaque requête, et il allonge une liste où le milieu est déjà moins
        // vu que les bords.
        //
        // La plomberie reste — `dispatch`, `ask_answer`, `AskPanel` : un fil
        // ouvert au moment du retrait pourrait encore appeler, et une erreur
        // « outil inconnu » coûterait un tour. Le nettoyage est un travail à
        // part, pas un effet de bord de celui-ci.
        {
            "name": "plan",
            "description": "Propose ton plan à l'humain AVANT d'écrire du code, et attends sa réponse. Appelle-le dès qu'il te demande un plan (« fais un plan », « propose-moi », « comment tu ferais »), et de toi-même avant tout travail qui touche plusieurs fichiers ou qui t'oblige à choisir à sa place — un comportement, une UX, une structure. Pas pour une retouche d'une ligne. Il l'affiche dans un encadré à part, pas dans ton message : n'y répète donc pas le plan. ÉCRIS POUR QUELQU'UN QUI N'A PAS LU LE CODE : des phrases courtes, ce qui change pour lui, pas les noms de fonctions. La réponse dit s'il valide, ce qu'il a choisi, ou sa correction ; ne code qu'après un « validé ».",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "le sujet, en quelques mots" },
                    "steps": { "type": "array", "items": { "type": "string" }, "description": "ce que tu vas faire, 3 à 5 lignes, une idée par ligne, sans jargon" },
                    "skip": { "type": "array", "items": { "type": "string" }, "description": "ce que tu ne feras PAS, quand ça pourrait surprendre. Vide sinon" },
                    "choices": {
                        "type": "array",
                        "description": "les décisions qui lui reviennent, chacune avec ses options. Mets ta recommandation en premier. Vide s'il n'y a rien à trancher",
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": { "type": "string" },
                                "options": { "type": "array", "items": { "type": "string" } }
                            },
                            "required": ["question", "options"], "additionalProperties": false
                        }
                    }
                },
                "required": ["title", "steps"], "additionalProperties": false
            }
        },
        {
            "name": "push",
            "description": "Pousse des commits sur le dépôt distant — À LA PLACE de `git push`, qui t'est refusé depuis le shell. L'humain voit ce qui part, avec une relecture automatique (secrets, fichiers .env, bugs probables), et décide : tu attends sa réponse. Seule une réponse qui commence par « Poussé » veut dire que c'est parti ; n'importe quoi d'autre veut dire que RIEN n'est parti — lis-la, elle dit pourquoi, et souvent ce qu'il faut corriger. Commite d'abord : seuls les commits partent. Après « Poussé », s'il y a une cible de déploiement, appelle `deploy_watch`. Mode `autonome` : SEULEMENT quand l'humain t'a dit explicitement de pousser sans lui demander (« finis et pousse sans me demander », « je pars, pousse quand c'est prêt »). Personne ne regarde : les vérifications et la relecture tournent seules, et si l'une d'elles relève un point « attention », ou si la relecture n'aboutit pas, RIEN ne part — la réponse te donne la liste : corrige, commite, et rappelle `push` en autonome. Ne contourne jamais un refus autrement.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": { "type": "string", "description": "le dépôt, relatif à la racine du projet — vide ou « . » pour la racine. Facultatif quand un seul dépôt a des commits à pousser" },
                    "why": { "type": "string", "description": "en une phrase, pour l'humain : ce que ce push livre" },
                    "autonome": { "type": "boolean", "description": "vrai seulement si l'humain a demandé explicitement de pousser sans lui : pas de fenêtre, ça part si la relecture ne relève rien de bloquant" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "fork",
            "description": "Ouvre une conversation PARALLÈLE à partir de celle-ci et lui confie un travail. Elle hérite de tout ce qu'on vient de se dire — tu n'as rien à réexpliquer — puis part de son côté : elle travaille pendant que ce fil-ci continue. Deux usages, un seul outil : quand un travail va produire beaucoup de bruit (essais, lectures, allers-retours) et que ce fil doit rester lisible ; et quand tu veux lancer quelque chose sans bloquer la conversation. Rend la main TOUT DE SUITE, sans le résultat : un repère s'affiche ici, l'humain ira le lire quand il voudra. N'attends rien d'elle dans ce tour-ci. À ne pas utiliser pour ce qui tient en une réponse — un fil de plus a un coût.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "ce qu'on lira sur l'onglet — trois ou quatre mots, le sujet et pas le verbe" },
                    "brief": { "type": "string", "description": "ce qu'elle doit faire : le but, la limite de ce qu'elle touche, et à quoi on verra que c'est fait. Écris-le pour quelqu'un qui a lu cette conversation — c'est le cas — mais nomme quand même les fichiers et les décisions qui comptent." }
                },
                "required": ["title", "brief"], "additionalProperties": false
            }
        },
        {
            "name": "send_to",
            "description": "Envoie un message à une personne de ton organisation Better Vibes — « envoie ça à Boris ». Il arrive dans son inbox, où il l'ouvre comme une conversation avec son propre agent. `to` est son prénom, son nom ou son email, tel que l'humain l'a dit. Le message doit se suffire à lui-même : la personne n'a pas lu cette conversation, donc donne le contexte, les fichiers, les erreurs, ce qu'on attend d'elle. Rend « envoyé » ou une erreur qui liste les personnes connues.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "à qui : prénom, nom ou email" },
                    "title": { "type": "string", "description": "une ligne courte, 120 caractères au plus : ce qu'on lira dans la liste de son inbox" },
                    "message": { "type": "string", "description": "le message complet, en markdown, compréhensible sans cette conversation" }
                },
                "required": ["to", "title", "message"], "additionalProperties": false
            }
        },
        {
            "name": "slack_reply",
            "description": "Écrit dans le fil Slack d'où vient cette conversation. C'est LE SEUL moyen pour la personne de te lire : elle ne voit ni tes messages ici, ni tes outils. Appelle-le quand tu as la réponse, quand tu dois lui poser une question, ou pour dire que c'est en cours si le travail est long. Écris pour elle : court, sans jargon de code si elle n'est pas développeuse, et dans le format de Slack (mrkdwn) — *gras* avec une étoile, _italique_, `code`, ```bloc```, <https://url|texte> pour un lien, des puces avec •. Pas de titres #, pas de **double étoile**, pas de tableaux. Refusé hors d'une conversation venue de Slack.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "le message, en mrkdwn Slack, tel que la personne le lira" }
                },
                "required": ["text"], "additionalProperties": false
            }
        },
        {
            "name": "agent_submit",
            "description": "Fait valider par l'humain un agent autonome, écrit par toi dans `.better-vibes/agents/<nom>.md`. À appeler après chaque création ou changement : non validée, la fiche ne part pas. Seule une réponse avec `approved: true` vaut accord. Format : un en-tête entre deux lignes `---`, puis les instructions. Champs : name ; model (identifiant Claude) ; sources: [noms] ; tools: [outils de Claude Code comme Read, Grep, Glob, et `mcp__serveur` ou `mcp__serveur__outil`] — tout le reste lui est refusé ; maxParallel ; maxPerDay ; enabled: true|false. Une source se déclare dans `.better-vibes/sources.json` : {\"sources\":[{\"name\",\"url\",\"key\",\"everyMinutes\"}]} ; Better Vibes y lit `<url>/inbox` et `<url>/claim`. Une clé ne s'écrit jamais : `key` est son nom, l'humain la saisit au PC dans les réglages du projet, et un serveur de `.better-vibes/mcp.json` la reçoit dans un en-tête par `Bearer ${secret:nom}`. N'écris ni ne change une fiche que si l'humain le demande.",
            "inputSchema": {
                "type": "object",
                "properties": { "agent": { "type": "string", "description": "le nom du fichier, sans .md" } },
                "required": ["agent"], "additionalProperties": false
            }
        },
        {
            "name": "agents_status",
            "description": "Où en sont les agents autonomes du projet : validés ou non, dernier passage du veilleur sur chaque source, erreurs, conversations en cours.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "conversation_start",
            "description": "Ouvre une autre conversation, visible de l'humain, et lui confie un travail séparé. Elle ne sait rien de la tienne : le brief doit se suffire. Rend la main tout de suite ; son dernier message te reviendra. Trois au plus à la fois.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "ce qu'on lira sur l'onglet, trois ou quatre mots" },
                    "brief": { "type": "string", "description": "le travail : contexte, but, limites, ce qu'elle doit te rendre" },
                    "tools": { "type": "array", "items": { "type": "string" }, "description": "moins d'outils que toi ; sans ce champ, les mêmes" }
                },
                "required": ["title", "brief"], "additionalProperties": false
            }
        },
        {
            "name": "conversation_done",
            "description": "Déclare ton travail terminé. À appeler en dernier, une fois le résultat produit ; réponds ensuite seulement « Terminé. », sans résumé : la conversation se range seule. Avec `failed`, elle reste sous les yeux de l'humain.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "failed": { "type": "boolean", "description": "vrai si le résultat attendu n'existe pas ; dis d'abord en une phrase ce qui a bloqué" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "browser_profile",
            "description": "Crée un profil de navigateur temporaire, vide, pour préparer ce que l'humain va essayer sans toucher à ses propres sessions. Tes outils browser_* s'y ouvrent ensuite : connecte-toi (browser_login avec un compte du coffre, ou ce que le projet prévoit), choisis ce qu'il faut (compte, organisation, réglages, données), va jusqu'à la page à essayer et vérifie qu'elle s'affiche comme il doit la voir. Puis mets l'identifiant rendu dans `profile` du bloc `tester` : le lien rouvre exactement ce profil. Un profil par situation à montrer ; reprends le même tant qu'elle ne change pas. Gardés : cookies, stockage local, sessions du site. Pas gardés : ce qui est saisi sans être envoyé, et le stockage propre à un onglet (sessionStorage). Il s'efface après 24 h sans servir.",
            "inputSchema": {
                "type": "object",
                "properties": { "name": { "type": "string", "description": "ce que l'humain lira sur l'onglet, en deux ou trois mots : « Accueil, office »" } },
                "required": ["name"], "additionalProperties": false
            }
        },
        {
            "name": "browser_open",
            "description": "Ouvre une adresse dans le navigateur intégré du projet et rend ce que la page montre : textes, liens, boutons et champs, ceux qu'on manipule portant une référence (e12). Avec `identity`, dans les sessions de cette identité. C'est une page à toi, dans le même profil que le navigateur de l'humain : là où il est connecté, tu l'es aussi — donc ce que tu y fais est réel, et fait en son nom. Pour l'adresse d'un service, prends celle de services_list.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "l'adresse entière, http ou https" },
                    "identity": identity,
                    "device": { "type": "string", "enum": ["ordinateur", "iphone", "android", "tablette"], "description": "se présenter comme cet appareil : taille, tactile, densité et nom du navigateur. Ordinateur au départ ; reste valable ensuite" },
                    "width": { "type": "number", "description": "une autre largeur, en pixels. Seule et sous 600, c'est un iPhone de cette largeur" }
                },
                "required": ["url"], "additionalProperties": false
            }
        },
        {
            "name": "browser_read",
            "description": "Relit la page ouverte, sans la recharger. Préfère-le à une capture pour savoir ce qu'il y a et agir dessus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "find": { "type": "string", "description": "ne garder que ce qui contient ce texte, et ce qui le situe" },
                    "actions_only": { "type": "boolean", "description": "seulement ce qui se manipule" },
                    "wait_for": { "type": "string", "description": "attendre d'abord que ce texte apparaisse, 15 secondes au plus" },
                    "identity": identity
                },
                "additionalProperties": false
            }
        },
        {
            "name": "browser_act",
            "description": "Un geste dans la page ouverte : click, type (remplace le contenu d'un champ), select (un choix d'une liste), scroll, press (une touche). Rend ce que le geste a changé : inutile de relire la page ensuite, sauf pour voir le reste.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["click", "type", "select", "scroll", "press"] },
                    "target": { "type": "string", "description": "la référence (e12), ou le texte exact et visible du bouton, du lien, du champ. Facultatif pour scroll et press" },
                    "text": { "type": "string", "description": "type : le texte. select : le choix. press : Enter, Escape, Tab, ArrowDown… scroll : up pour remonter" },
                    "submit": { "type": "boolean", "description": "type : appuyer sur Entrée ensuite" },
                    "accept_dialog": { "type": "boolean", "description": "répondre oui si la page demande une confirmation. Sinon c'est non, et on te le dit" },
                    "identity": identity
                },
                "required": ["action"], "additionalProperties": false
            }
        },
        {
            "name": "browser_screenshot",
            "description": "Photographie la page ouverte : pour juger un rendu, ou montrer le résultat à l'humain. Rend l'image et son chemin.",
            "inputSchema": {
                "type": "object",
                "properties": { "full_page": { "type": "boolean", "description": "toute la page, pas seulement l'écran" }, "identity": identity },
                "additionalProperties": false
            }
        },
        {
            "name": "browser_console",
            "description": "Les erreurs de la page ouverte : console, exceptions, requêtes échouées, boîtes de dialogue.",
            "inputSchema": {
                "type": "object",
                "properties": { "all": { "type": "boolean", "description": "tous les messages, pas seulement les erreurs" }, "identity": identity },
                "additionalProperties": false
            }
        },
        {
            "name": "browser_login",
            "description": "Connecte ta page avec un compte du coffre du projet : Better Vibes remplit le formulaire lui-même, tu ne vois jamais le mot de passe. Si la session est déjà ouverte, rien n'est tapé. À n'appeler que si la page te demande de te connecter. Respecte la consigne de l'humain rendue avec le compte. Ne demande jamais un mot de passe dans la conversation : s'il manque un compte, l'humain l'ajoute dans Réglages du projet > Aperçu.",
            "inputSchema": {
                "type": "object",
                "properties": { "account": { "type": "string", "description": "le nom du compte ; la situation les liste. Facultatif dans une identité liée à un compte : c'est le sien, et aucun autre" }, "identity": identity },
                "additionalProperties": false
            }
        },
        {
            "name": "process_list",
            "description": "Liste les process du projet — des enchaînements d'étapes déjà réglés (concevoir un asset, le modéliser, le vérifier…), menés par leurs propres agents, avec des portes où l'humain tranche — et leurs tâches récentes. Pour chaque process : son identifiant, ses étapes, ses entrées (nom, obligatoire ou non, valeurs permises). À appeler avant de faire toi-même un travail qu'un process couvre : si l'un convient, lance-le.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "process_start",
            "description": "Lance un process avec ses entrées et rend l'identifiant de la tâche. Elle avance seule, dans ses propres conversations : ne fais pas le travail en parallèle et ne reste pas à l'attendre en boucle. Dis à l'humain ce que tu as lancé, puis termine ton tour : cette conversation reçoit un message quand la tâche est finie. C'est l'humain qui répond à ses portes, pas toi.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "process": { "type": "string", "description": "l'identifiant rendu par process_list" },
                    "inputs": { "type": "object", "description": "les valeurs, par nom d'entrée : { \"name\": \"bandit\", \"kind\": \"character\" }. Une demande en texte libre se donne complète : les agents du process n'ont pas lu cette conversation.", "additionalProperties": true }
                },
                "required": ["process"], "additionalProperties": false
            }
        },
        {
            "name": "process_read",
            "description": "Où en est une tâche de process : son étape, ce qui tourne, le nombre d'essais, les derniers comptes rendus et fichiers rendus, et la question posée à l'humain s'il y en a une. Pour répondre à « où en est… » ou relire le résultat une fois la tâche finie.",
            "inputSchema": {
                "type": "object",
                "properties": { "task": { "type": "string", "description": "l'identifiant rendu par process_start ou process_list" } },
                "required": ["task"], "additionalProperties": false
            }
        },
        {
            "name": "chantier_open",
            "description": "Ouvre une sous-tâche du chantier : une conversation neuve, avec son propre agent, qui se met au travail tout de suite. Rend la main aussitôt, sans le résultat : dis ce que tu as lancé et termine. Son agent ne connaît ni la fiche ni ton échange avec l'humain.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "trois à six mots, le sujet" },
                    "brief": { "type": "string", "description": "la consigne complète : ce qu'il faut faire, les limites, les décisions qui comptent, les fichiers utiles, et à quoi on verra que c'est fini" }
                },
                "required": ["title", "brief"], "additionalProperties": false
            }
        },
        {
            "name": "chantier_read",
            "description": "Lit une sous-tâche du chantier : son état et son dernier message entier, ou l'avancement et les rendus d'un process.",
            "inputSchema": {
                "type": "object",
                "properties": { "task": { "type": "string", "description": "l'identifiant entre crochets dans la liste des sous-tâches" } },
                "required": ["task"], "additionalProperties": false
            }
        },
        {
            "name": "chantier_update",
            "description": "Réécrit la fiche du chantier. Chaque champ donné REMPLACE l'ancien ; un champ omis ne bouge pas. Garde-la courte : ce qui n'est plus vrai ou plus utile s'en va.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "state": { "type": "string", "description": "où on en est maintenant, 1500 caractères au plus : ce qui est fait, ce qui reste, ce qui bloque. Pas un journal" },
                    "decisions": { "type": "array", "items": { "type": "string" }, "description": "la liste ENTIÈRE des décisions clés encore valables, 8 au plus, une phrase chacune avec sa raison (300 caractères)" },
                    "goal": { "type": "string", "description": "seulement si l'humain change le but, 600 caractères au plus" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "tasks_list",
            "description": "Liste les tâches du projet : id, titre, état, parent, origine (`born`). C'est la source de vérité — n'écris JAMAIS un fichier de tâche à la main, le format et le vocabulaire d'états sont tenus par ces outils.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "state": { "type": "string", "description": "ne garder qu'un état : en_attente, en_cours, a_valider, terminee, echouee, bloquee" },
                    "open": { "type": "boolean", "description": "ne garder que les tâches non closes" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "task_get",
            "description": "Lit une tâche entière : la demande d'origine, le rendu, les vérifications.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"], "additionalProperties": false
            }
        },
        {
            "name": "task_create",
            "description": "Crée une tâche : du travail POUR PLUS TARD, que tu ne fais pas maintenant. Elle est écrite dans le dépôt, elle attend, et elle partira dans SON PROPRE FIL quand l'humain la lancera depuis le tableau — ce n'est pas toi qui l'exécuteras. Si le travail est à faire tout de suite, dans cette conversation, alors ne crée pas de tâche : fais-le. L'identifiant et les dates sont produits par l'outil — ne les fournis pas et ne les invente pas. Le titre doit être un résumé court et lisible, pas le verbatim de la demande : la demande complète va dans `request`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "résumé court, une ligne" },
                    "request": { "type": "string", "description": "la demande complète, telle quelle" },
                    "parent": { "type": "string", "description": "id de la tâche parente, pour une sous-tâche" },
                    "born": {
                        "type": "string",
                        "description": "l'identifiant de la tâche dont celle-ci EST NÉE. Un lien latéral, sans hiérarchie : on travaillait sur celle-là, et elle a fait apparaître celle-ci. À ne pas confondre avec `parent`, qui découpe un but en morceaux PRÉVUS — ici rien n'était prévu, et les deux tâches restent de plein droit. Un seul identifiant : naître a une origine. Si tu donnes déjà `parent` et que c'est la même tâche, laisse ce champ vide — la filiation le dit. Un identifiant inconnu n'est pas retenu, et on te le dira plutôt que de te laisser croire au lien."
                    },
                    "domain": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "les zones du produit que la tâche touche. Choisis UNIQUEMENT parmi les identifiants listés dans la situation ; n'en invente aucun, un domaine inconnu est ignoré. Plusieurs sont normaux — une retouche touche souvent deux zones, et ce n'est pas une raison de scinder la tâche. Omets si tu ne sais pas."
                    },
                    "nature": {
                        "type": "string",
                        "enum": ["bug", "feature", "chore"],
                        "description": "ce que la tâche est. `bug` : quelque chose marchait ou devrait marcher et ne marche pas. `feature` : quelque chose de neuf. `chore` : remaniement, nettoyage, mise à jour — rien ne doit changer à l'écran. Omets si aucune ne va : mieux vaut pas classé que mal classé."
                    },
                    "goal": {
                        "type": "string",
                        "description": "RÉSERVÉ AUX BUTS. Un but est une grosse chose qu'on va découper en sous-tâches — « éditeur de cinématique », « refonte de l'inspecteur ». Écris ce qu'on vise ET à quoi on saura que c'est fini. Une tâche ordinaire n'a pas de but : elle a une demande, et ce champ reste vide. Si tu fournis `parent`, n'y touche pas — c'est le parent qui porte le but."
                    },
                    "decisions": {
                        "type": "string",
                        "description": "Ce qui a été TRANCHÉ en discutant, et pourquoi. « On vendore le tokenizer plutôt que publier un paquet partagé, parce qu'il n'importe rien et qu'il n'y a pas de workspace pnpm » : un choix qui engage la suite, avec sa raison.\n\nN'IMPORTE QUELLE TÂCHE peut en porter — un but comme une retouche, une sous-tâche comme sa mère. Une tâche ordinaire tranche parfois pour de bon, et l'arbitrage vaut alors autant que celui d'un but.\n\nMAIS OMETS LE CHAMP si rien n'a été tranché, et c'est le cas de la plupart des tâches. Ce champ ne vaut que parce qu'il est rare : ce qu'on y cherche, c'est l'endroit où sont les arbitrages qui comptent. Une tâche qui décide à chaque fois n'a plus de décisions, elle a un journal — et un journal, personne ne le relit. Faire un choix technique en travaillant n'est pas trancher : trancher, c'est fermer une option qu'on aurait pu prendre.\n\nLA FORME, et elle n'est pas négociable — une décision se lit en deux temps : **une phrase en gras** qui énonce le choix, puis une ou deux phrases qui donnent la raison. Rien d'autre. On doit pouvoir ne lire que le gras et avoir tous les arbitrages. Trois phrases par décision au plus : une justification qui déborde n'est pas plus convaincante, elle est seulement moins relue.\n\nCE QUI N'Y VA PAS. Un fait qui reste vrai EN DEHORS de ce but. Le test : « est-ce que ça vaudrait encore pour une autre feature du même domaine ? » Si oui, ce n'est pas une décision de ce but — c'est un fait de domaine ou de projet. Le réexpliquer ici le condamne à être réexpliqué la fois suivante, et c'est ce qui fait gonfler les décisions sans qu'on voie pourquoi. Dis-le plutôt en une ligne dans la conversation : l'humain décidera de le promouvoir.\n\nUne décision longue est presque toujours un fait rangé au mauvais niveau, pas une décision compliquée."
                    },
                    "frontier": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "RÉSERVÉ AUX BUTS. Ce qui reste à faire et n'a PAS encore de sous-tâche : les zones d'ombre, les questions ouvertes, ce dont on a parlé sans le découper. Une ligne par élément, pas de date, pas d'ordre, pas d'estimation — c'est une liste de choses, jamais un plan. Ce champ empêche la progression de mentir : sans lui, « 3 sur 7 » laisse croire à une fin qui n'existe pas. Ce qui devient une sous-tâche en sort."
                    }
                },
                "required": ["title"], "additionalProperties": false
            }
        },
        {
            "name": "task_set_state",
            "description": "Change l'état d'une tâche. Vocabulaire fermé : en_attente (pas commencée, elle attend d'être lancée), en_cours (quelqu'un y travaille EN CE MOMENT — c'est l'atelier qui l'y met en la lançant, tu n'as pas à le faire), a_valider (fini de ton côté, l'humain doit regarder), terminee (clos — c'est l'humain qui clôt, pas toi), echouee, bloquee (tu t'arrêtes et tu poses une question : ce n'est pas un échec).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "state": { "type": "string" }
                },
                "required": ["id", "state"], "additionalProperties": false
            }
        },
        {
            // **`task_start` n'est plus annoncé.** Zéro appel, tous projets et
            // toute l'histoire confondus. Sa propre description disait
            // pourquoi : « à n'appeler que si l'humain vient de le demander »
            // — or quand l'humain le demande, il a le tableau sous les yeux et
            // le bouton dessus. L'outil attendait un cas qui ne se présente
            // pas.
            //
            // La plomberie reste, comme pour `ask` : un fil ouvert au moment du
            // retrait pourrait encore appeler.
            "name": "task_set_result",
            "description": "Écrit ce que tu as fait et bascule la tâche en a_valider. Trois temps, et un seul est obligatoire : ce qui a été fait, ce que tu as vu sans le faire, ce qui reste à vérifier À LA MAIN — et ce dernier est presque toujours vide.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "result": { "type": "string", "description": "ce qui a été fait. Factuel, cite les fichiers touchés — pas de prose.\n\nET NOMME CE QUI LE PROUVE : la commande qui a tourné et ce qu'elle a rendu. « `pnpm test` passe, 16 cas dont 6 étaient rouges avant » est une preuve ; « j'ai bien vérifié » n'en est pas une. Une confiance que tu annonces n'est réfutable par rien ; un code de sortie, si. Si tu n'as rien fait tourner, dis-le aussi — c'est un fait, et il vaut mieux que son absence." },
                    "notes": { "type": "string", "description": "ce que tu as VU SANS LE FAIRE : un problème à côté, une piste, une dette aperçue en passant. Omets s'il n'y a rien — la plupart des tâches ne signalent rien, et une note inventée coûte plus qu'elle ne rapporte." },
                    "checks": { "type": "array", "items": { "type": "string" }, "description": "CE QU'AUCUNE COMMANDE NE PEUT COUVRIR, et rien d'autre. Le plus souvent : rien. Omets le champ.\n\nDeux questions avant d'écrire une ligne, dans cet ordre. Est-ce qu'une commande déclarée le vérifie déjà ? Alors elle n'a rien à faire ici : la preuve est le verdict de cette commande, et il va dans `result`. Est-ce que ça pourrait s'automatiser ? Alors écris le test au lieu de la ligne — une machine qui vérifie à chaque fois vaut mieux qu'un humain qui vérifie une fois.\n\nCe qui survit à ces deux questions, c'est ce qu'il faut des yeux pour voir : un rendu, une animation, un enchaînement, « est-ce que c'est bien ce que je voulais ». Une action par ligne, avec le résultat attendu.\n\nMesuré sur ce dépôt : 146 cases écrites sur 30 tâches, zéro cochée. Une liste que personne ne coche n'est pas un filet, c'est un décor — et elle apprend à sauter la section, y compris le jour où elle contient la seule chose qui comptait." }
                },
                "required": ["id", "result"], "additionalProperties": false
            }
        },
        {
            "name": "deploy_watch",
            "description": "Se faire prévenir du PROCHAIN déploiement d'une cible. À appeler juste après un push (outil `push`) : le push rend la main tout de suite, mais ce qu'il déclenche dure des minutes et se termine chez le fournisseur — sans ça, tu annonces « poussé » et tu n'apprendras jamais que le build a cassé. Une cible est ce que le projet suit — une branche chez Vercel, un service chez Railway ; la situation les liste avec leur identifiant. Rend la main AUSSITÔT, sans le verdict : ne l'attends pas dans ce tour. Si un build y tourne déjà, c'est celui-là qui est suivi. Le verdict te sera glissé dans ton tour s'il dure encore, et rappelé par la situation sinon : succès avec l'adresse, échec avec la fin du journal de build. Réarmer sur la même cible remplace la surveillance précédente.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "identifiant de la cible, quand le projet en suit plusieurs ; inutile s'il n'y en a qu'une" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "deploy_log",
            "description": "Le journal de build complet d'un déploiement, par son identifiant. Le début est coupé, jamais la fin : dans un journal de build, la cause est en bas. À utiliser quand la fin de journal reçue avec un échec ne suffit pas à conclure.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "deployment": { "type": "string", "description": "l'identifiant du déploiement, tel qu'il t'a été annoncé" },
                    "target": { "type": "string", "description": "identifiant de la cible ; sans lui, on essaie celles du projet" }
                },
                "required": ["deployment"], "additionalProperties": false
            }
        },
        {
            "name": "service_logs",
            "description": "Dernières lignes de sortie d'un service ou d'une commande. Avec `match`, on filtre d'abord et on coupe ensuite : c'est ce qu'il faut quand un démarrage bavard a repoussé l'erreur hors des dernières lignes. Les logs complets sont aussi sur disque, dans .better-vibes/logs/<id>.log, et se lisent avec les outils de fichiers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "lines": { "type": "number", "description": "nombre de lignes finales, 80 par défaut" },
                    "match": { "type": "string", "description": "ne garder que les lignes contenant ce texte, casse indifférente. Le filtre s'applique AVANT la coupe." }
                },
                "required": ["id"], "additionalProperties": false
            }
        }
    ])
}

fn dispatch(app: &AppHandle, caller: &Caller, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "better-vibes", "version": env!("CARGO_PKG_VERSION") }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => {
            // The list depends on the project: it's the one saying whether it
            // opens its tasks. The token identifies the caller, as for
            // `tools/call`.
            let with_tasks = tasks_enabled(app, &caller.project_id);
            // **La liste est la même pour un fork que pour son parent**, et ce
            // n'est pas une négligence.
            //
            // Un fork n'a pas le droit d'en ouvrir un autre — rien ne surveille
            // un fork, une chaîne de trois tournerait sans que personne puisse
            // dire ce qui se passe — et on retirait donc l'outil de sa liste.
            // C'était l'endroit le plus propre pour le dire, et le plus cher
            // possible pour le faire.
            //
            // Le cache d'entrée est indexé **par préfixe de requête**, pas par
            // session : un fork touche les entrées de son parent parce qu'il
            // envoie les mêmes jetons dans le même ordre. Or la liste d'outils
            // ouvre ce préfixe. Un outil en moins, et tout ce qui suit est
            // invalidé — l'héritage entier repasse en entrée fraîche, à chaque
            // fork. C'est-à-dire précisément l'économie pour laquelle un fork
            // existe plutôt qu'un fil neuf.
            //
            // La règle survit intacte : elle est appliquée à l'appel, où elle
            // ne coûte qu'un tour, et dans le cas rare où l'agent essaie.
            let with_forks = forks_enabled(app, &caller.project_id);
            // **Pas de cible, pas d'outils** — la même règle que pour les
            // tâches, et pour la même raison : un outil annoncé puis refusé
            // coûte un tour et un peu de confiance. Un projet qui ne livre nulle
            // part n'a rien à surveiller, et `deploy_watch` n'aurait rien à lui
            // répondre que « ce projet ne suit aucune cible ».
            //
            // Varie par projet, jamais entre un fork et son parent : le préfixe
            // de cache reste partagé, ce qui est tout ce que la note ci-dessus
            // demande.
            let store = app.state::<crate::projects::SharedStore>();
            let with_deploys = !crate::deploys::load(&store, &caller.project_id).is_empty();
            // Par projet, comme les cibles : un projet relié à Slack le montre
            // à tous ses fils, Slack ou non — le préfixe de cache reste le même
            // pour un fil et ses forks. L'appel, lui, refuse hors d'un fil Slack.
            let with_slack = slack_enabled(app, &caller.project_id);
            let with_processes = processes_enabled(app, &caller.project_id);
            let chief = crate::process::is_chief(&caller.conversation);
            // Un agent autonome ne voit que ce que sa fiche lui donne.
            if let Some(m) = crate::crew::member(app, &caller.conversation)? {
                let all = all_tools();
                let mine: Vec<&Value> = all
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|t| t["name"].as_str().is_some_and(|n| m.may_call(n)))
                    .collect();
                return Ok(json!({ "tools": mine }));
            }
            Ok(json!({ "tools": tools(with_tasks, with_forks, with_deploys, with_slack, with_processes, chief) }))
        }
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or("outil non nommé")?;
            let args = params.get("arguments").cloned().unwrap_or(Value::Null);
            call_tool(app, caller, name, args)
        }
        other => Err(format!("méthode inconnue : {other}")),
    }
}

fn text_result(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }] })
}

/// What we tell a fork about **its own condition**, before its brief.
///
/// Not a style guide. A fork works in a place nobody is looking at, and every
/// rule here follows from that one fact: what serves a conversation someone is
/// reading live — thinking out loud, announcing the plan, asking as you go —
/// serves nothing here, and buries the three lines that do.
///
/// Written by us and not by the agent that asks for the fork: it is the frame,
/// and a frame one may choose not to set is not one. The brief goes after,
/// last, so it is what the model reads with the most attention.
const FORK_RULES: &str = "Tu es une conversation parallèle. On vient de t'ouvrir depuis un autre fil, qui continue sans toi pendant que tu travailles.

Ce que ça change :

- **Fais tout ce que l'humain demande, dans l'ordre demandé, sans sauter d'étape.** Ce qui lui est destiné — texte à rédiger, réponse, liste, question — va en entier dans ton dernier message : c'est le seul qu'il lit, et rien de ce qu'il a demandé n'est du bruit.
- **Personne ne te lit en direct.** Tu es un onglet à côté. C'est ton DERNIER message qui sera lu, et souvent lui seul.
- **Finis par un compte rendu court** : ce que tu as fait, ce qui a changé dans le dépôt, ce qui reste ou ce qui bloque. Quelques lignes. Pas de titres, pas de plan, pas de récapitulatif de ton raisonnement.
- **Pas de préambule.** N'annonce pas ce que tu vas faire : fais-le.
- **Tu ne poses pas de question pour avancer.** Tu as le contexte du fil dont tu sors — sers-t'en. S'il te manque vraiment quelque chose, dis-le en une phrase et arrête-toi : quelqu'un viendra te répondre ici même.
- **Reste dans le périmètre du brief.** Ce que tu découvres à côté, nomme-le dans ton compte rendu ; ne le corrige pas au passage.
- **Tu n'ouvres pas de conversation parallèle à ton tour.**

Le brief :

";

/// Ce qu'on répond quand on a attendu qu'une chose déclarée soit prête.
///
/// Extrait de `service_start` pour que `service_restart` dise exactement la
/// même chose : rapporté du terrain, après un redémarrage `service_logs` ne
/// rendait que le préambule du démarrage, et il fallait aller écrire un fichier
/// en attendant puis revenir sonder. Le fait « prêt sur tel port » existait —
/// il est dans le préambule de situation — mais seulement aux frontières de
/// tour, ce qui ne sert à rien quand on veut enchaîner tout de suite.
///
/// **La sortie ne vient qu'avec l'échec.** Un succès n'a rien à raconter, et
/// vingt lignes collées sous « c'est prêt » noieraient le verdict.
fn ready_text(
    sup: &tauri::State<'_, Supervisor>,
    project_id: &str,
    service: &services::Service,
    verdict: services::Ready,
) -> String {
    let tail = || {
        let all = services::service_logs(sup.clone(), project_id.to_string(), service.id.clone());
        all[all.len().saturating_sub(20)..].join("\n")
    };
    let status = services::status_of(sup, project_id, vec![service.clone()]);
    let url = services::url_of(service, status[0].detected_port);

    match verdict {
        // A task that finishes isn't a failure: its exit code IS its result.
        services::Ready::Done(0) => format!("« {} » a réussi (code 0).", service.name),
        services::Ready::Done(code) => format!(
            "« {} » a échoué (code {code}).\n\nDernières lignes :\n{}",
            service.name,
            tail()
        ),
        services::Ready::Ready => format!(
            "« {} » est prêt.{}",
            service.name,
            url.map(|u| format!(" Adresse : {u}")).unwrap_or_default()
        ),
        services::Ready::Failed(code) => format!(
            "« {} » s'est arrêté avant d'être prêt (code {}).\n\nDernières lignes :\n{}",
            service.name,
            code.map(|c| c.to_string()).unwrap_or_else(|| "inconnu".into()),
            tail()
        ),
        services::Ready::Timeout => format!(
            "« {} » tourne toujours mais son port n'a pas répondu dans le délai.\n\nDernières lignes :\n{}",
            service.name,
            tail()
        ),
        services::Ready::Unverifiable => format!(
            "« {} » est lancé. Aucun port déclaré ni détecté : impossible de vérifier qu'il est prêt — je ne le prétends pas.",
            service.name
        ),
    }
}

/// Pose une question à l'humain — ou un plan — et attend sa réponse.
///
/// Blocking, and that's the point: the agent really stops. It's only possible
/// because each request has its own thread — otherwise the whole server would
/// wait with it. `plan` absent, c'est une question ; présent, l'interface
/// dessine l'encadré de plan à la place.
fn wait_human(
    app: &AppHandle,
    caller: &Caller,
    question: &str,
    options: Value,
    plan: Option<Value>,
    push: Option<Value>,
    verdict: Option<Verdict>,
) -> Result<Value, String> {
    let server = app.state::<McpServer>();
    let is_plan = plan.is_some();
    let ask_id = server
        .next_ask
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    held(&server.asks).insert(
        ask_id,
        Pending {
            conversation: Some(caller.conversation.clone()),
            tx,
        },
    );

    if let Some(v) = verdict {
        held(&server.verdicts).insert(ask_id, v);
    }

    let _ = app.emit(
        "agent://ask",
        json!({
            "conversation": caller.conversation,
            "askId": ask_id,
            "question": question,
            "options": options,
            "plan": plan,
            "push": push,
        }),
    );

    // **On n'attend pas l'humain au bout d'un appel d'outil.** Il valide
    // souvent plus tard, du téléphone ou à la voix ; or le moteur coupe un
    // appel resté sans réponse au bout de cinq minutes environ, bien avant
    // son `MCP_TOOL_TIMEOUT` — et la réponse arrivée entre les deux était
    // remise à un fil que plus rien n'écoutait : perdue, la conversation
    // semblait bloquée.
    //
    // D'où deux temps. Quelques minutes d'attente, sous ce plafond : la
    // réponse de qui est devant l'écran repart dans le même tour. Passé ce
    // délai, l'outil rend « en attente », la question reste ouverte partout
    // (PC, téléphone, assistant vocal), l'agent finit son tour, et la
    // réponse, quand elle vient, part en message et relance le travail
    // (`answerAsk`, `answerQuestion`). Sans limite de durée.
    //
    // The answer says **how** it was given. A bare string didn't tell a
    // click from a keystroke: over several questions in a row, nothing
    // recalled which one was being answered, nor whether “Section in the
    // task” was one of the choices or an idea of their own.
    let pending = |_| {
        // Retirée **sous le verrou** : une réponse arrivée à la dernière
        // milliseconde est déjà dans le tuyau, et on la prend.
        if held(&server.asks).remove(&ask_id).is_none() {
            if let Ok(answer) = rx.try_recv() {
                return Ok(text_result(answer));
            }
        }
        Ok(text_result(if is_plan { PLAN_PENDING } else { ASK_PENDING }.to_string()))
    };
    match rx.recv_timeout(ASK_WAIT) {
        Ok(answer) => Ok(text_result(answer)),
        // Le délai, ou le tour fini sous nos pieds (`release_turn`).
        Err(e) => pending(e),
    }
}

/// Combien de temps une question attend sa réponse **dans le tour**.
///
/// Sous les cinq minutes au bout desquelles le moteur abandonne un appel
/// d'outil muet : c'est nous qui rendons la main, avec un état clair, et non
/// lui avec une erreur qui n'est pas la nôtre.
pub(crate) const ASK_WAIT: std::time::Duration = std::time::Duration::from_secs(4 * 60);

/// Ce que lit l'agent quand son plan attend encore. Pas une erreur : un état.
const PLAN_PENDING: &str = "En attente de validation. Ton plan est affiché à l'humain      (PC, téléphone, assistant vocal) et y reste ouvert sans limite de durée.      Termine ton tour maintenant, en une phrase qui dit que tu attends sa      validation : ne réécris pas le plan, n'en commence rien. Sa réponse      t'arrivera en message et relancera le travail.";

/// Pareil pour une question.
const ASK_PENDING: &str = "En attente de réponse. Ta question est affichée à l'humain      (PC, téléphone, assistant vocal) et y reste ouverte sans limite de durée.      Termine ton tour maintenant, en une phrase qui dit que tu attends sa      réponse, sans rien faire de ce que la question attendait. Sa réponse      t'arrivera en message et relancera le travail.";

/// Les plans sont-ils coupés dans ce projet (`plans` = `off`) ?
///
/// Absent, c'est le comportement d'origine : l'agent propose, l'humain valide.
/// Seule la valeur `off` le change — une faute de frappe ne doit pas faire
/// coder un agent sans validation.
pub(crate) fn plans_off(map: &std::collections::BTreeMap<String, String>) -> bool {
    map.get("plans").map(String::as_str) == Some("off")
}

/// Les deux réglages de push d'un projet : `(relecture, demander)`.
///
/// Absents, c'est le comportement d'origine — on relit, et on demande.
/// Seules les valeurs `off` et `auto` les changent : une faute de frappe à la
/// main dans `settings.json` ne doit pas faire partir un push sans fenêtre.
pub(crate) fn push_settings(
    map: &std::collections::BTreeMap<String, String>,
) -> (bool, bool) {
    let reviewed = map.get("pushReview").map(String::as_str) != Some("off");
    let ask = map.get("pushAsk").map(String::as_str) != Some("auto");
    (reviewed, ask)
}

/// A push nobody watches — the human said so, before leaving.
///
/// **The same two readers as the screen, but they hold the button here**:
/// with no one to decide, a finding marked `attention` or a review that didn't
/// come back means nothing leaves, and the agent gets the list to fix. Notes
/// don't stop it; they go back with the answer, so the thread keeps them for
/// whoever reads it on their return.
///
/// **Deux réglages du projet le desserrent** (`push_settings`) : sans relecture
/// (`pushReview` = `off`), seules les vérifications rapides lisent le diff ; et
/// quand l'humain a choisi que l'agent pousse sans lui demander (`pushAsk` =
/// `auto`), rien ne retient le push — `strict` est faux, les remarques
/// repartent avec la réponse mais ne bloquent plus.
fn push_alone(
    app: &AppHandle,
    cwd: &std::path::Path,
    reviewed: bool,
    strict: bool,
) -> Result<String, String> {
    let pending = crate::git::pending_of(cwd)?;
    let review = if reviewed {
        crate::review::review_of(app, cwd, false)
    } else {
        crate::review::Review::default()
    };
    let line = |f: &crate::review::Finding| {
        let where_ = match (f.file.as_str(), f.line) {
            ("", _) => String::new(),
            (file, Some(l)) => format!("{file}:{l} — "),
            (file, None) => format!("{file} — "),
        };
        let what = if f.kind == "review" { f.text.clone() } else { format!("{} ({})", f.kind, f.text) };
        format!("- [{}] {where_}{what}", f.level)
    };
    let findings: Vec<&crate::review::Finding> =
        pending.checks.iter().chain(review.findings.iter()).collect();

    if strict && !review.error.is_empty() {
        return Ok(format!(
            "Pas poussé : la relecture n'a pas abouti ({}). Rien n'est parti. Sans relecture, un push sans humain ne part pas : rappelle `push` en autonome, ou laisse l'humain décider.",
            review.error
        ));
    }
    let blocking: Vec<String> = findings.iter().filter(|f| f.level == "attention").map(|f| line(f)).collect();
    if strict && !blocking.is_empty() {
        return Ok(format!(
            "Pas poussé : la relecture a relevé {} point(s) bloquant(s). Rien n'est parti.

{}

Corrige ce qui doit l'être, commite, puis rappelle `push` en autonome. Si un point est un faux positif, ne pousse pas autrement : laisse l'humain décider à son retour.",
            blocking.len(),
            blocking.join("
")
        ));
    }

    let done = crate::git::push_seen(cwd, &pending.head, &|_| {})?;
    let notes: Vec<String> = findings.iter().map(|f| line(f)).collect();
    let said = |head: String| {
        let mut out = vec![head];
        if !review.summary.is_empty() {
            out.push(format!("Relecture : {}", review.summary));
        }
        if !review.error.is_empty() {
            out.push(format!("La relecture n'a pas abouti ({}).", review.error));
        }
        if !reviewed {
            out.push("Relecture désactivée dans les réglages du projet.".into());
        }
        if !notes.is_empty() {
            out.push(format!("{} :
{}", if strict { "Remarques non bloquantes" } else { "Remarques (le projet pousse sans demander : elles n'ont rien bloqué)" }, notes.join("
")));
        }
        out.join("

")
    };
    Ok(match done.status {
        "pushed" => {
            let n = done.hashes.len();
            said(format!(
                "Poussé {} : {n} commit{} vers {} ({}).",
                if strict { "sans humain" } else { "sans demander, comme le veut le projet" },
                if n > 1 { "s" } else { "" },
                done.target,
                done.hashes.join(", ")
            ))
        }
        "moved" => "Pas poussé : la branche a bougé pendant la relecture. Rien n'est parti ; rappelle `push` en autonome.".into(),
        "behind" => format!("Pas poussé : {} a des commits que tu n'as pas. Rien n'est parti ; récupère-les (pull), puis rappelle `push`.", done.target),
        _ => format!("Pas poussé : git a refusé. Rien n'est parti.

{}", done.message),
    })
}

fn call_tool(app: &AppHandle, caller: &Caller, name: &str, args: Value) -> Result<Value, String> {
    let project_id = caller.project_id.as_str();
    match crate::crew::member(app, &caller.conversation)? {
        Some(m) if !m.may_call(name) => return Err(format!("« {name} » n'est pas dans ta fiche.")),
        None if matches!(name, "conversation_start" | "conversation_done") => return Err("cet outil est celui d'un agent autonome".into()),
        _ => {}
    }
    let store = app.state::<SharedStore>();
    let sup = app.state::<Supervisor>();

    let declared = services::read(&store, project_id)?;
    let id_arg = || -> Result<String, String> {
        args.get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| "paramètre `id` manquant".to_string())
    };
    let find = |id: &str| {
        declared
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| format!("service inconnu : {id}"))
    };

    match name {
        "services_list" => {
            let status = services::status_of(&sup, &project_id, declared.clone());
            let rows: Vec<Value> = declared
                .iter()
                .zip(status.iter())
                .map(|(s, st)| {
                    json!({
                        "id": s.id,
                        "name": s.name,
                        "dir": s.dir,
                        "port": s.port,
                        "command": s.command,
                        // `service` runs, `task` finishes — and their success
                        // isn't read in the same place.
                        "kind": s.kind,
                        // Exclusive resources: two things sharing a name will
                        // never run together.
                        "locks": s.locks,
                        "running": st.running,
                        // null = undeterminable, no declared port
                        "ready": st.ready,
                        // Given, never inferred: see `url_of`.
                        "url": services::url_of(s, st.detected_port),
                        "lastExit": st.last_exit
                    })
                })
                .collect();
            Ok(text_result(
                serde_json::to_string_pretty(&rows).unwrap_or_else(|_| "[]".into()),
            ))
        }

        "service_start" => {
            let service = find(&id_arg()?)?;
            match services::start_of(app, &store, &sup, &project_id, service.clone())? {
                services::Start::AlreadyRunning => {
                    return Ok(text_result(format!(
                        "« {} » tourne déjà. Rien n'a été relancé — utilise service_restart si c'est ce que tu veux.",
                        service.name
                    )))
                }
                // This isn't a failure, it's a one-place queue. We say who is
                // blocking and since when, so the agent can choose between
                // waiting and stopping the other.
                services::Start::Blocked { lock, by_name, since, .. } => {
                    return Ok(text_result(format!(
                        "« {} » n'a PAS été lancé : « {} » retient la ressource « {} » depuis {}. \
                         Attends qu'elle se libère, ou arrête « {} » d'abord.",
                        service.name, by_name, lock, since_ms(since), by_name
                    )))
                }
                services::Start::Started => {}
            }

            // A task you don't follow returns nothing: asking for a build
            // without knowing its result has no object. So the default follows
            // the nature of the thing rather than a fixed value.
            let wait = args
                .get("wait")
                .and_then(Value::as_bool)
                .unwrap_or(service.kind.finishes());

            if !wait {
                return Ok(text_result(format!(
                    "« {} » lancé. Le port peut mettre du temps à répondre : vérifie avec                      services_list, ou rappelle avec wait: true pour un verdict.",
                    service.name
                )));
            }

            let timeout = std::time::Duration::from_millis(
                args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(60_000),
            );
            let verdict = services::wait_ready(&sup, &project_id, &service, timeout);
            Ok(text_result(ready_text(&sup, project_id, &service, verdict)))
        }


        // Une exécution s'arrête ici aussi, et par le même geste.
        //
        // `find` interroge `services.json`, où une exécution n'est écrite nulle
        // part — elle serait donc « inconnue » alors qu'elle tourne. On la
        // reconnaît à son préfixe et on s'adresse directement au superviseur,
        // qui est le seul à savoir ce qui vit.
        "service_stop" => {
            let id = id_arg()?;
            if crate::runs::is_run(&id) {
                services::stop_of(app, &sup, &project_id, &id)?;
                return Ok(text_result(format!("« {id} » arrêté.")));
            }
            let service = find(&id)?;
            services::stop_of(app, &sup, &project_id, &service.id)?;
            Ok(text_result(format!("« {} » arrêté.", service.name)))
        }

        "service_restart" => {
            let service = find(&id_arg()?)?;
            services::stop_of(app, &sup, &project_id, &service.id)?;
            match services::start_of(app, &store, &sup, &project_id, service.clone())? {
                services::Start::Started => {
                    // **Relancer, c'est presque toujours pour enchaîner.** Sans
                    // ça il fallait sonder : `service_logs` juste après un
                    // redémarrage ne rend que le préambule du démarrage, et le
                    // fait « prêt sur tel port » n'arrivait qu'au préambule du
                    // tour suivant. On attendait donc en écrivant autre chose,
                    // puis on revenait voir. Le défaut par défaut est ici
                    // l'inverse de `service_start` : on ne redémarre pas une
                    // chose pour la laisser derrière soi.
                    let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(true);
                    if !wait {
                        return Ok(text_result(format!("« {} » relancé.", service.name)));
                    }
                    let timeout = std::time::Duration::from_millis(
                        args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(60_000),
                    );
                    let verdict = services::wait_ready(&sup, project_id, &service, timeout);
                    Ok(text_result(format!(
                        "« {} » relancé. {}",
                        service.name,
                        ready_text(&sup, project_id, &service, verdict)
                    )))
                }
                // The stop did happen: say so, or the agent believes nothing
                // moved when the service is gone.
                services::Start::Blocked { lock, by_name, since, .. } => Ok(text_result(format!(
                    "« {} » a été arrêté mais PAS relancé : « {} » retient « {} » depuis {}.",
                    service.name, by_name, lock, since_ms(since)
                ))),
                services::Start::AlreadyRunning => Ok(text_result(format!(
                    "« {} » tournait encore au moment de relancer — rien n'a changé.",
                    service.name
                ))),
            }
        }

        // **Y compris pour une exécution**, et c'était la promesse de
        // `run_start` : « rend un identifiant à passer à `service_logs` ». Elle
        // était fausse — le contrôle d'existence lit `services.json`, où une
        // exécution n'est pas, et rendait « service inconnu » sur la sortie
        // qu'on venait de produire. Le superviseur, lui, la garde comme les
        // autres : c'est le contrôle qui était trop étroit, pas le stockage.
        "service_logs" => {
            let id = id_arg()?;
            if !crate::runs::is_run(&id) {
                find(&id)?;
            }
            let n = args.get("lines").and_then(Value::as_u64).unwrap_or(80) as usize;
            let all = services::service_logs(sup.clone(), project_id.to_string(), id);

            // **Les N dernières lignes ne suffisent pas quand le démarrage
            // bavarde.** Rapporté du terrain : le boot de Nest crache trois
            // cents lignes de routes, et l'erreur qui compte passe à la trappe
            // au-dessus. Le journal entier est sur disque et se lit avec les
            // outils de fichiers — mais faire ce détour pour trouver « error »
            // dans un fichier qu'on vient de produire est un détour de trop.
            //
            // Sans motif, rien ne change. Avec, on filtre **puis** on coupe :
            // les vingt dernières lignes contenant le motif, pas le motif dans
            // les vingt dernières lignes — l'inverse ne trouverait jamais ce
            // qu'on cherche, qui est justement plus haut.
            let needle = args
                .get("match")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_lowercase);

            let kept: Vec<&String> = match &needle {
                Some(m) => all.iter().filter(|l| l.to_lowercase().contains(m)).collect(),
                None => all.iter().collect(),
            };
            let tail: Vec<&str> = kept[kept.len().saturating_sub(n)..]
                .iter()
                .map(|s| s.as_str())
                .collect();

            Ok(text_result(if tail.is_empty() {
                match &needle {
                    // Deux silences différents, et les confondre enverrait
                    // chercher au mauvais endroit : rien du tout, ou rien qui
                    // corresponde.
                    Some(m) => format!(
                        "aucune ligne ne contient « {m} » — {} lignes en tout dans ce journal.",
                        all.len()
                    ),
                    None => "aucune sortie".to_string(),
                }
            } else {
                tail.join("\n")
            }))
        }

        // **Le seul outil qui promet quelque chose pour plus tard.**
        //
        // Les autres agissent et rendent un résultat. Celui-ci ne rend qu'une
        // promesse : le verdict arrivera par un autre chemin, dans ce tour s'il
        // dure encore, par la situation sinon. D'où le texte de retour, qui dit
        // surtout ce qu'il ne faut PAS faire — attendre ici.
        "deploy_watch" => {
            let want = args
                .get("target")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let targets = crate::deploys::load(&store, project_id);
            let target = match want {
                Some(id) => targets
                    .into_iter()
                    .find(|t| t.id == id)
                    .ok_or_else(|| format!("cible inconnue : {id}"))?,
                // **On ne choisit pas à sa place quand il y a un choix.** Une
                // cible, c'est évident ; deux, et deviner reviendrait à
                // surveiller le mauvais projet sans que rien ne le dise.
                None => {
                    let mut list = targets;
                    if list.len() > 1 {
                        let names: Vec<String> = list
                            .iter()
                            .map(|t| format!("{} [{}]", t.name, t.id))
                            .collect();
                        return Err(format!(
                            "ce projet suit plusieurs cibles : précise `target`. {}",
                            names.join(" · ")
                        ));
                    }
                    list.pop()
                        .ok_or("ce projet ne suit aucune cible de déploiement")?
                }
            };

            let name = target.name.clone();
            let watch = crate::deploys::arm(app, project_id, &caller.conversation, target)?;

            Ok(text_result(format!(
                "{}\n\nNe l'attends pas dans ce tour : le verdict te sera glissé s'il dure \
                 encore, et rappelé par la situation sinon. En cas d'échec tu recevras la fin \
                 du journal de build ; `deploy_log` en donne le reste.",
                if watch.deployment.is_empty() {
                    format!("J'attends le prochain déploiement de « {name} ».")
                } else {
                    format!(
                        "Un déploiement de « {name} » tourne DÉJÀ (identifiant {}) : \
                         c'est celui-là que je suis.",
                        watch.deployment
                    )
                }
            )))
        }

        "deploy_log" => {
            let deployment = args
                .get("deployment")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("paramètre `deployment` manquant")?
                .to_string();
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            Ok(text_result(crate::deploys::log_of(
                app,
                &store,
                project_id,
                &deployment,
                target,
            )?))
        }

        // Le seul outil qui **crée** ce qu'il lance.
        //
        // Les autres agissent sur du déclaré, dont l'identifiant existe déjà —
        // d'où le `find(&id)?` qui les précède. Ici l'identifiant naît du
        // lancement, et c'est ce qu'on rend : sans lui, personne ne pourrait
        // relire la sortie de ce qu'il vient de démarrer.
        "run_start" => {
            let command = args
                .get("command")
                .and_then(Value::as_str)
                .ok_or("paramètre `command` manquant")?
                .to_string();
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let dir = args.get("dir").and_then(Value::as_str).map(str::to_string);
            let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(false);
            let timeout = args.get("timeoutMs").and_then(Value::as_u64);

            let started = tauri::async_runtime::block_on(crate::runs::run_start(
                app.clone(),
                project_id.to_string(),
                name,
                command,
                dir,
                Some(caller.conversation.clone()),
                Some(wait),
                timeout,
            ))?;

            // **Rien n'a été lancé, et c'est la bonne nouvelle.** Un deuxième
            // build sur le même dossier `target` pendant que le premier tourne
            // ne casse pas seulement le second : il casse les deux.
            if started.already_running {
                return Ok(text_result(format!(
                    "RIEN n'a été lancé : « {} » tourne DÉJÀ, avec cette commande exacte (identifiant {}). \
                     Ne la relance pas par-dessus. `service_logs` avec cet identifiant pour voir où elle en est, \
                     `service_stop` si tu veux vraiment l'arrêter avant.",
                    started.name, started.id
                )));
            }

            if !started.finished {
                return Ok(text_result(format!(
                    "lancé : {} (identifiant {}). {}",
                    started.name,
                    started.id,
                    // **Trois façons de repartir sans verdict, et une seule est
                    // un piège** : celle où l'attente a été coupée. L'agent qui
                    // la lit vient de voir son tour s'interrompre, et sans cette
                    // phrase il conclut que le lancement a échoué — alors que la
                    // commande, elle, n'a rien vu passer.
                    if started.interrupted {
                        "Ton ATTENTE a été interrompue, PAS la commande : elle tourne toujours et ira jusqu'au bout. N'annonce pas un échec, et surtout ne la relance pas. `service_logs` avec cet identifiant pour suivre, `service_stop` si tu veux vraiment l'arrêter. Sa fin te sera annoncée."
                    } else if wait {
                        "Le délai est passé et elle tourne toujours — `service_logs` avec cet identifiant pour suivre, `service_stop` pour l'arrêter. Sa fin te sera annoncée quand même, puisque tu ne l'as pas obtenue ici."
                    } else {
                        "Ne l'attends pas : sa fin te sera glissée dans ce tour si tu y es encore, et rappelée dans la situation sinon. `service_logs` avec cet identifiant pour lire la sortie."
                    }
                )));
            }

            // **La sortie vient avec l'échec, et seulement avec lui.** Un
            // succès n'a rien à raconter — c'est tout l'intérêt d'un code de
            // sortie — alors qu'un échec sans ses lignes oblige à un second
            // appel pour apprendre ce qui s'est passé, et à ce compte-là
            // attendre n'aura servi à rien.
            let tail = || {
                let all = services::service_logs(sup.clone(), project_id.to_string(), started.id.clone());
                all[all.len().saturating_sub(40)..].join("\n")
            };
            Ok(text_result(match started.code {
                Some(0) => format!("« {} » a réussi (code 0).", started.name),
                Some(c) => format!(
                    "« {} » a ÉCHOUÉ (code {c}).\n\nDernières lignes :\n{}",
                    started.name,
                    tail()
                ),
                None => format!(
                    "« {} » s'est arrêtée sans code — arrêtée à la main, sans doute.\n\nDernières lignes :\n{}",
                    started.name,
                    tail()
                ),
            }))
        }

        // --- the question
        //
        // Blocking, and that's the point: the agent really stops. It's only
        // possible because each request has its own thread — otherwise the whole
        // server would wait with it.
        // --- le plan
        //
        // La même attente que `ask`, et pour la même raison : l'agent s'arrête
        // vraiment. Ce qui change, c'est ce que l'interface dessine — un
        // encadré de plan, pas une question — d'où le champ `plan` en plus.
        "plan" => {
            // **Plans coupés par le projet : rien n'attend.** L'outil reste
            // annoncé — la liste ouvre le préfixe de cache, la changer par
            // projet coûterait plus qu'elle ne rapporte — mais il rend la main
            // aussitôt, sans fenêtre ni attente : un plan qui expire sans
            // réponse bloquait le travail qu'on voulait voir avancer.
            if plans_off(&crate::settings::read(&store, project_id)) {
                return Ok(text_result(
                    "Plans désactivés dans les réglages de ce projet : rien n'attend de \
                     validation, personne ne verra ce plan. Considère-le validé tel que \
                     tu l'as écrit, avec ta recommandation pour chaque décision, et \
                     enchaîne directement. Dis dans ton dernier message les choix que tu \
                     as faits à sa place."
                        .to_string(),
                ));
            }
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .ok_or("paramètre `title` manquant")?;
            let list = |k: &str| args.get(k).cloned().unwrap_or(json!([]));
            let plan = json!({
                "steps": list("steps"),
                "skip": list("skip"),
                "choices": list("choices"),
            });
            wait_human(app, caller, title, json!([]), Some(plan), None, None)
        }

        "ask" => {
            let question = args
                .get("question")
                .and_then(Value::as_str)
                .ok_or("paramètre `question` manquant")?;
            let options = args.get("options").cloned().unwrap_or(json!([]));
            wait_human(app, caller, question, options, None, None, None)
        }

        // --- the release
        //
        // **The same wait as a plan**, because it is the same thing: the agent
        // proposes, the human decides. What is checked here is only what would
        // make the question pointless — a repository that doesn't exist, or
        // has nothing to push — so the human is never asked for nothing.
        "worktrees_list" => {
            let root = crate::projects::root_of(&store, project_id)?;
            let all = crate::worktrees::list(&root)?;
            Ok(text_result(serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?))
        }

        "worktree_create" => {
            let root = crate::projects::root_of(&store, project_id)?;
            let said = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
            let folder = crate::worktrees::create(&root, &said("name"), &said("from"), &said("repo"))?;
            Ok(text_result(format!("Créé : {} (branche {}).", root.join(&folder).display(), said("name"))))
        }

        "push" => {
            let root = crate::projects::root_of(&store, project_id)?;
            let wanted = args
                .get("repo")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            let repo = crate::git::push_candidate(&root, wanted)?;
            let why = args
                .get("why")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            // Les réglages du projet d'abord : « pousser sans demander »
            // l'emporte sur la fenêtre, et ne retient rien ; `autonome` garde
            // sa règle — personne ne regarde, une alerte arrête tout.
            let (reviewed, ask) = push_settings(&crate::settings::read(&store, project_id));
            let alone = args.get("autonome").and_then(Value::as_bool).unwrap_or(false);
            if !ask || alone {
                let cwd = root.join(&repo.path);
                return Ok(text_result(push_alone(app, &cwd, reviewed, ask)?));
            }
            let question = format!("Pousser {} ?", repo.name);
            wait_human(
                app,
                caller,
                &question,
                json!([]),
                None,
                Some(json!({ "repo": repo, "why": why })),
                None,
            )
        }

        // --- les agents autonomes
        "conversation_start" => Ok(text_result(crate::crew::start_child(app, &caller.conversation, &args)?)),
        "conversation_done" => Ok(text_result(crate::crew::declare(app, &caller.conversation, &args)?)),

        "agent_submit" => {
            let id = args.get("agent").and_then(Value::as_str).ok_or("paramètre `agent` manquant")?;
            let root = crate::projects::root_of(&store, project_id)?;
            let card = crate::agentfile::load(&root, id)?;
            let w = crate::agentfile::whole(&store, project_id, card)?;
            if crate::agentfile::approved(app, project_id, &w) {
                return Ok(text_result("Cette version est déjà validée.".into()));
            }
            let mut missing: Vec<String> = w
                .sources
                .iter()
                .map(|s| s.key.clone())
                .chain(w.servers.iter().flat_map(crate::mcpconf::keys_of))
                .filter(|k| !crate::agentfile::present(project_id, k))
                .collect();
            missing.sort();
            missing.dedup();
            let question = crate::agentfile::question(&w, &missing);
            let verdict = Verdict::Approve {
                project: project_id.to_string(),
                card: w.card.id.clone(),
                print: w.print.clone(),
                background: w.card.enabled,
            };
            wait_human(app, caller, &question, json!([{ "label": "Valider cet agent" }, { "label": "Ne pas valider" }]), None, None, Some(verdict))
        }

        "agents_status" => {
            let root = crate::projects::root_of(&store, project_id)?;
            let agents: Vec<Value> = crate::agentfile::all(&root)
                .into_iter()
                .map(|c| match c.and_then(|c| crate::agentfile::whole(&store, project_id, c)) {
                    Ok(w) => json!({
                        "agent": w.card.id,
                        "name": w.card.name,
                        "enabled": w.card.enabled,
                        "approved": crate::agentfile::approved(app, project_id, &w),
                        "sources": w.sources.iter().map(|s| json!({
                            "name": s.name,
                            "everyMinutes": s.every_minutes,
                            "keyPresent": crate::agentfile::present(project_id, &s.key),
                            "watcher": crate::inboxes::status(app, project_id, &s.name),
                        })).collect::<Vec<_>>(),
                    }),
                    Err(e) => json!({ "error": e }),
                })
                .collect();
            let out = json!({
                "background": crate::service::background(app),
                "agents": agents,
                "conversations": crate::crew::list(app, project_id)?,
            });
            Ok(text_result(serde_json::to_string_pretty(&out).unwrap_or_default()))
        }

        // --- un message à quelqu'un de l'organisation
        //
        // Le compte vit dans l'interface (la session Supabase), pas ici : on lui
        // passe la demande, elle résout le destinataire et écrit, puis répond
        // par `mcp_reply`. Même plomberie que `ask`, en court : aucun humain à
        // attendre, seulement une écriture en base.
        "send_to" => {
            let field = |k: &str| {
                args.get(k)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string)
                    .ok_or(format!("paramètre `{k}` manquant"))
            };
            let to = field("to")?;
            let title = field("title")?;
            let message = field("message")?;

            let server = app.state::<McpServer>();
            let id = server
                .next_ask
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            held(&server.asks).insert(id, Pending { conversation: None, tx });
            let _ = app.emit(
                "org://send",
                json!({
                    "sendId": id,
                    "projectId": caller.project_id,
                    "conversation": caller.conversation,
                    "to": to,
                    "title": title,
                    "message": message,
                }),
            );
            match rx.recv_timeout(std::time::Duration::from_secs(30)) {
                Ok(reply) => {
                    let v: Value = serde_json::from_str(&reply).unwrap_or(Value::Null);
                    let text = v.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                    if v.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                        Ok(text_result(text))
                    } else {
                        Err(text)
                    }
                }
                Err(_) => {
                    held(&server.asks).remove(&id);
                    Err("personne n'a pris l'envoi : Better Vibes n'est pas connecté à un compte sur ce poste.".into())
                }
            }
        }

        // --- le navigateur intégré (`browser.rs`)
        n if n.starts_with("browser_") => {
            let a = crate::browser::tool(app, project_id, &caller.conversation, n, &args)?;
            let mut content = vec![json!({ "type": "text", "text": a.text })];
            if let Some(data) = a.image {
                content.push(json!({ "type": "image", "data": data, "mimeType": "image/png" }));
            }
            Ok(json!({ "content": content }))
        }

        // --- les process
        //
        // Le moteur vit dans une page (`src/store/process.ts`) : on lui passe
        // le geste. Répondre à une porte n'a pas d'outil ici, exprès : une
        // porte existe pour qu'un humain regarde.
        "process_list" | "process_start" | "process_read" => {
            let field = |k: &str| {
                args.get(k)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .ok_or(format!("paramètre `{k}` manquant"))
            };
            let mut body = match name {
                "process_list" => json!({ "action": "list" }),
                "process_read" => json!({ "action": "read", "task": field("task")? }),
                _ => json!({
                    "action": "start",
                    "process": field("process")?,
                    "inputs": args.get("inputs").cloned().unwrap_or(json!({})),
                }),
            };
            body["to"] = json!("agent");
            body["conversation"] = json!(caller.conversation);
            let done = crate::process::act(app, &caller.project_id, body)?;
            Ok(text_result(done.get("text").and_then(Value::as_str).unwrap_or("").to_string()))
        }

        // --- le chantier
        //
        // Même chemin que les process : l'état se lit et s'écrit dans une page
        // (`src/store/chantierTools.ts`). La conversation dit quel chantier.
        "chantier_open" | "chantier_read" | "chantier_update" => {
            if !crate::process::is_chief(&caller.conversation) {
                return Err("cet outil est celui d'un chef de chantier".into());
            }
            let mut body = if args.is_object() { args.clone() } else { json!({}) };
            let needed: &[&str] = match name {
                "chantier_open" => &["title", "brief"],
                "chantier_read" => &["task"],
                _ => &[],
            };
            for k in needed {
                if body.get(*k).and_then(Value::as_str).is_none_or(|v| v.trim().is_empty()) {
                    return Err(format!("paramètre `{k}` manquant"));
                }
            }
            // Après les arguments : l'agent ne choisit ni le geste ni l'appelant.
            body["action"] = json!(name.replace('_', "-"));
            body["conversation"] = json!(caller.conversation);
            let done = crate::process::act(app, &caller.project_id, body)?;
            Ok(text_result(done.get("text").and_then(Value::as_str).unwrap_or("").to_string()))
        }

        // --- Slack
        //
        // Le poste sait quel fil Slack va avec quelle conversation
        // (`slack_threads`, dans Supabase) : on lui passe la main, comme pour
        // `send_to`, et c'est la fonction `slack` qui poste avec le bot token.
        "slack_reply" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or("paramètre `text` manquant")?
                .to_string();
            let server = app.state::<McpServer>();
            let id = server
                .next_ask
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            held(&server.asks).insert(id, Pending { conversation: None, tx });
            let _ = app.emit(
                "slack://reply",
                json!({
                    "replyId": id,
                    "projectId": caller.project_id,
                    "conversation": caller.conversation,
                    "text": text,
                }),
            );
            match rx.recv_timeout(std::time::Duration::from_secs(30)) {
                Ok(reply) => {
                    let v: Value = serde_json::from_str(&reply).unwrap_or(Value::Null);
                    let text = v.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                    if v.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                        Ok(text_result(text))
                    } else {
                        Err(text)
                    }
                }
                Err(_) => {
                    held(&server.asks).remove(&id);
                    Err("personne n'a pris la réponse : Better Vibes n'est pas connecté à un compte sur ce poste.".into())
                }
            }
        }

        // --- the fork
        //
        // Everything here happens **before** anyone works: a tab in the file, a
        // session split off, an event. The interface is the one that starts the
        // process and sends the brief — it owns the columns, and a conversation
        // that exists on disk but on no screen would be work ordered into the
        // void.
        //
        // It returns at once, and that is the whole feature. An agent that
        // waited for its fork would have paid for a second process to do
        // sequentially what it already did well alone.
        "fork" => {
            if !forks_enabled(app, project_id) {
                return Err(
                    "les conversations parallèles ne sont pas activées sur ce projet".into(),
                );
            }
            // **Le seul endroit qui dise non.** La liste annoncée ne le fait
            // plus — l'y faire coûtait le cache de tout l'héritage, voir
            // `tools/list` — donc c'est ici, et seulement ici, qu'un fork
            // apprend qu'il n'en ouvre pas un autre. Un tour perdu dans le cas
            // rare, contre un préfixe recalculé à chaque fois.
            if !crate::conversations::parent_of(&store, project_id, &caller.conversation)
                .is_empty()
            {
                return Err("une conversation parallèle n'en ouvre pas d'autre : fais le travail et rends ton compte rendu".into());
            }

            let title = args
                .get("title")
                .and_then(Value::as_str)
                .ok_or("paramètre `title` manquant")?;
            let brief = args
                .get("brief")
                .and_then(Value::as_str)
                .filter(|b| !b.trim().is_empty())
                .ok_or("paramètre `brief` manquant")?;

            let child =
                crate::conversations::spawn_fork(&store, project_id, &caller.conversation, title)?;

            // **A failed fork is not a failure.** Without the inherited session
            // the child starts fresh — `boot` opens one when no pointer is
            // remembered — and works from the brief alone. That is a degraded
            // fork, not a dead one, and we say which of the two the caller got:
            // it is the only one who could compensate.
            let inherited = match crate::agent::fork_session(
                app,
                project_id,
                &caller.conversation,
                &child.id,
            ) {
                Ok(_) => true,
                Err(e) => {
                    log::warn!("[fork] contexte non hérité ({e}) : démarrage sur le brief seul");
                    false
                }
            };

            // Deux champs pour deux usages, et surtout pas un seul redécoupé à
            // l'arrivée : `prompt` part au modèle, `brief` s'affiche. Le fil du
            // fork montre ce qu'on lui a demandé, pas les consignes de cadrage
            // — elles sont vraies pour lui, elles n'apprennent rien à qui vient
            // lire.
            // Le fork est démarré par l'atelier du projet : visible, ou caché
            // dans le service quand aucune fenêtre ne le montre.
            crate::service::ensure_workspace(app, project_id);
            let _ = app.emit(
                "forks://spawned",
                json!({
                    "projectId": project_id,
                    "parent": caller.conversation,
                    "id": child.id,
                    "title": child.title,
                    "prompt": format!("{FORK_RULES}{brief}"),
                    "brief": brief,
                }),
            );

            Ok(text_result(if inherited {
                format!(
                    "« {} » est ouverte à côté et démarre avec tout le contexte de ce fil. Ne l'attends pas : reprends ici, son compte rendu s'écrira dans son onglet.",
                    child.title
                )
            } else {
                format!(
                    "« {} » est ouverte à côté, mais le contexte de ce fil n'a PAS pu lui être transmis : elle ne connaît que le brief. Ne l'attends pas — et si le brief supposait ce qu'on s'est dit ici, dis-le à l'humain, c'est lui qui pourra la remettre sur les rails.",
                    child.title
                )
            }))
        }

        // --- tasks
        //
        // A single door for writing. So the file format and the state vocabulary
        // are never rebuilt from memory.
        "tasks_list" => {
            let want = args.get("state").and_then(Value::as_str);
            let only_open = args.get("open").and_then(Value::as_bool).unwrap_or(false);
            let rows: Vec<Value> = crate::tasks::list_of(&store, project_id)
                .into_iter()
                .filter(|t| want.is_none_or(|w| t.state.as_str() == w))
                .filter(|t| {
                    !only_open
                        || !matches!(
                            t.state,
                            crate::tasks::TaskState::Terminee
                                | crate::tasks::TaskState::Echouee
                                | crate::tasks::TaskState::Annulee
                        )
                })
                .map(|t| {
                    json!({
                        "id": t.id, "title": t.title, "state": t.state.as_str(),
                        "parent": t.parent,
                        // Le lien latéral se lit ici plutôt qu'en ouvrant
                        // chaque tâche : sans lui, retrouver d'où vient une
                        // chose coûtait un appel par tâche.
                        "born": t.born,
                        "updated": t.updated
                    })
                })
                .collect();
            Ok(text_result(
                serde_json::to_string_pretty(&rows).unwrap_or_else(|_| "[]".into()),
            ))
        }

        "task_get" => {
            let task = crate::tasks::get_of(&store, project_id, &id_arg()?)?;
            Ok(text_result(
                serde_json::to_string_pretty(&task).unwrap_or_default(),
            ))
        }

        "task_create" => {
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .ok_or("paramètre `title` manquant")?;
            let asked_born = args
                .get("born")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let task = crate::tasks::create_of(
                app,
                &store,
                project_id,
                title,
                args.get("request").and_then(Value::as_str).map(str::to_string),
                args.get("parent").and_then(Value::as_str).map(str::to_string),
                args.get("born").and_then(Value::as_str).map(str::to_string),
                args.get("domain")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default(),
                args.get("nature").and_then(Value::as_str).map(str::to_string),
                args.get("goal").and_then(Value::as_str).map(str::to_string),
                args.get("decisions").and_then(Value::as_str).map(str::to_string),
                args.get("frontier")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default(),
            )?;
            let mut said = format!("Tâche créée : {} — « {} », en_attente.", task.id, task.title);
            // **Un lien refusé se dit.** Le taire laisserait croire à une
            // origine posée, et c'est exactement la perte silencieuse qu'on
            // cherchait à supprimer en ouvrant ce champ.
            if !asked_born.is_empty() && task.born.is_empty() {
                said.push_str(&format!(
                    " En revanche l'origine « {asked_born} » n'a PAS été retenue : identifiant inconnu, ou c'est déjà le parent. Le lien n'existe pas — vérifie l'identifiant avec tasks_list si tu y tiens."
                ));
            }
            Ok(text_result(said))
        }

        "task_set_state" => {
            let state = args
                .get("state")
                .and_then(Value::as_str)
                .ok_or("paramètre `state` manquant")?;
            let task = crate::tasks::set_state_of(app, &store, project_id, &id_arg()?, state)?;
            Ok(text_result(format!(
                "{} est maintenant {}.",
                task.id,
                task.state.as_str()
            )))
        }

        /* Lancer une tâche depuis la conversation.
         *
         * **Le cadrage vient d'ici.** Une tâche part quand l'humain valide son
         * brief dans l'atelier — sauf que le brief, on vient d'en parler dans
         * le fil. Le renvoyer cliquer ailleurs, c'est lui demander de recopier
         * à la main ce qu'on vient de se dire.
         *
         * **Et l'outil ne ment pas sur ce qui s'est passé.** C'est l'écran qui
         * lance — il ouvre la session et envoie le brief, Rust ne sait pas
         * faire ça seul — donc si aucune fenêtre d'atelier n'écoute, l'ordre
         * tombe dans le vide. Un outil qui répondrait « lancée » dans ce cas
         * serait la pire panne possible : l'humain croit que ça tourne, rien ne
         * tourne, et personne ne le découvre avant le lendemain.
         *
         * On vérifie donc **le fait, pas l'intention** : l'atelier bascule la
         * tâche en `en_cours` comme premier geste du lancement, et c'est ce
         * basculement qu'on attend sur le disque. Pas d'accusé de réception à
         * inventer, pas de canal de plus — l'effet est déjà observable, il
         * suffit de le regarder. */
        "task_start" => {
            let id = id_arg()?;
            let task = crate::tasks::get_of(&store, project_id, &id)?;
            if task.state.as_str() == "en_cours" {
                return Err(format!("{} tourne déjà.", task.id));
            }
            // Autant de places qu'en tient l'atelier, et pas une de plus : au-delà
            // il refuserait de son côté, l'attente expirerait, et on rendrait
            // « personne ne l'a prise » — qui serait faux. On le dit donc ici.
            // Sans les sous-tâches : celles qui portent un parent sont menées
            // par l'aperçu, dans sa propre boucle, et ne prennent aucune place
            // à l'atelier. Les compter refusait un lancement au nom d'une
            // retouche de page — un refus que rien à l'écran n'expliquait.
            let busy: Vec<_> = crate::tasks::list_of(&store, project_id)
                .into_iter()
                .filter(|t| t.state.as_str() == "en_cours" && t.parent.is_empty())
                .collect();
            if busy.len() >= SLOTS {
                // Sans conjuguer : « tourne » ou « tournent » selon le nombre
                // de places serait une phrase à retoucher le jour où SLOTS bouge.
                return Err(format!(
                    "Les {} places sont prises : {}. {} reste en attente.",
                    SLOTS,
                    busy
                        .iter()
                        .map(|t| format!("« {} »", t.title))
                        .collect::<Vec<_>>()
                        .join(" et "),
                    task.id
                ));
            }

            // Sans fenêtre sur le projet, c'est l'atelier caché du service qui
            // la prendra : on s'assure qu'il est là avant de l'appeler.
            crate::service::ensure_workspace(app, project_id);
            let _ = app.emit(
                "tasks://start",
                serde_json::json!({ "projectId": project_id, "id": id }),
            );

            for _ in 0..PICKUP_TRIES {
                std::thread::sleep(PICKUP_WAIT);
                if crate::tasks::get_of(&store, project_id, &id)
                    .map(|t| t.state.as_str() == "en_cours")
                    .unwrap_or(false)
                {
                    return Ok(text_result(format!(
                        "{} est lancée — « {} ». Son exécution se suit dans l'atelier.",
                        task.id, task.title
                    )));
                }
            }
            Err(format!(
                "{} n'a PAS été lancée : aucune fenêtre d'atelier ouverte sur ce projet ne l'a prise. Elle reste en attente.",
                task.id
            ))
        }

        "task_set_result" => {
            let result = args
                .get("result")
                .and_then(Value::as_str)
                .ok_or("paramètre `result` manquant")?;
            let checks = args
                .get("checks")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let notes = args.get("notes").and_then(Value::as_str).unwrap_or("");
            let task = crate::tasks::set_result_of(
                app,
                &store,
                project_id,
                &id_arg()?,
                result,
                notes,
                checks,
            )?;
            Ok(text_result(format!(
                "{} passe en a_valider, {} point(s) à vérifier.",
                task.id,
                task.checks.len()
            )))
        }

        other => Err(format!("outil inconnu : {other}")),
    }
}

/// Returns the human's answer to a question asked by `ask`.
///
/// `picked` is the index of the chosen option, absent when the answer was
/// written. That difference is what the agent couldn't see.
///
/// Rend `false` quand plus personne n'attendait — la question a expiré
/// (`wait_human`). L'interface envoie alors la réponse en message.
#[tauri::command]
pub fn ask_answer(app: AppHandle, ask_id: u64, answer: String, picked: Option<usize>) -> bool {
    let mut payload = json!({
        "answer": answer,
        "picked": picked,
        "free": picked.is_none(),
    });
    let verdict = held(&app.state::<McpServer>().verdicts).remove(&ask_id);
    match verdict {
        Some(Verdict::Nothing) => return true,
        // Rangé ici et pas par l'agent : c'est l'humain qui accepte, et la
        // réponse vaut même si plus personne ne l'attend.
        Some(Verdict::Approve { project, card, print, background }) => {
            let done = match picked {
                Some(0) => crate::agentfile::approve(&app, &project, &card, &print),
                _ => Err("pas validé".into()),
            };
            payload["approved"] = json!(done.is_ok());
            if let Err(e) = &done {
                payload["why"] = json!(e);
            }
            if done.is_ok() && background && !crate::service::background(&app) {
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = crate::service::service_set_background(app, true) {
                        log::error!("[agents] arrière-plan : {e}");
                    }
                });
            }
        }
        None => {}
    }
    app.state::<McpServer>().answer(ask_id, payload.to_string())
}

/// La réponse de l'interface à une demande qu'on lui a passée (`send_to`).
/// `text` est le JSON `{ ok, text }` qu'elle a composé.
#[tauri::command]
pub fn mcp_reply(app: AppHandle, id: u64, text: String) {
    let _ = app.state::<McpServer>().answer(id, text);
}

#[cfg(test)]
mod push_settings_tests {
    use super::push_settings;
    use std::collections::BTreeMap;

    fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn les_plans_ne_se_coupent_que_par_off() {
        use super::plans_off;
        assert!(!plans_off(&map(&[])));
        assert!(!plans_off(&map(&[("plans", "non")])));
        assert!(plans_off(&map(&[("plans", "off")])));
    }

    #[test]
    fn par_defaut_on_relit_et_on_demande() {
        assert_eq!(push_settings(&map(&[])), (true, true));
    }

    #[test]
    fn seules_off_et_auto_changent_quelque_chose() {
        assert_eq!(push_settings(&map(&[("pushReview", "off")])), (false, true));
        assert_eq!(push_settings(&map(&[("pushAsk", "auto")])), (true, false));
        assert_eq!(
            push_settings(&map(&[("pushReview", "non"), ("pushAsk", "oui")])),
            (true, true)
        );
    }
}

#[cfg(test)]
mod ask_tests {
    use super::{held, stub, Pending};

    #[test]
    fn une_question_sans_tour_ne_recoit_plus_rien_en_direct() {
        let server = stub(0);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        held(&server.asks).insert(1, Pending { conversation: Some("a".into()), tx });
        let (tx, _rx2) = std::sync::mpsc::sync_channel(1);
        held(&server.asks).insert(2, Pending { conversation: Some("b".into()), tx });
        let (tx, _rx3) = std::sync::mpsc::sync_channel(1);
        held(&server.asks).insert(3, Pending { conversation: None, tx });

        server.release_turn("a");
        // L'attente est réveillée, et la réponse part en message.
        assert!(rx.recv().is_err());
        assert!(!server.answer(1, "validé".into()));
        // Les autres fils, et les envois sans conversation, n'y perdent rien.
        assert!(server.answer(2, "oui".into()));
        assert!(server.answer(3, "{}".into()));
    }
}
