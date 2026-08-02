//! Serveur MCP local : ce que l'agent a le droit de savoir et de faire.
//!
//! Charte, invariant 6 — **rien ne s'exécute hors d'un poste**. L'agent ne
//! lance pas de serveur dans un shell : il passe par ici, et il obtient en
//! échange quelque chose qu'un shell ne lui donnerait pas — la **vérité** sur
//! ce qui tourne.
//!
//! Transport HTTP sur la boucle locale, une seule autorité, aucun processus
//! supplémentaire. L'URL porte un jeton aléatoire qui identifie le projet :
//! une session n'a accès qu'aux services du sien.
//!
//! Chaque appel passe par `session/request_permission` côté ACP — donc par
//! l'interface, donc par l'humain. On ne décide jamais à sa place.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::projects::SharedStore;
use crate::services::{self, Supervisor};

/// À qui appartient une session MCP : un projet, et la conversation d'où elle
/// parle.
///
/// La conversation compte : un outil qui pose une question doit la faire
/// apparaître **là où on l'a posée**, pas dans une colonne au hasard.
#[derive(Clone)]
pub struct Caller {
    pub project_id: String,
    pub conversation: String,
}

pub struct McpServer {
    pub port: u16,
    /// jeton -> appelant
    tokens: Mutex<HashMap<String, Caller>>,
    /// Questions en vol : identifiant -> par où la réponse revient.
    asks: Mutex<HashMap<u64, std::sync::mpsc::SyncSender<String>>>,
    next_ask: std::sync::atomic::AtomicU64,
}

impl McpServer {
    /// Rend l'URL de la conversation, en créant son jeton au besoin.
    pub fn url_for(&self, project_id: &str, conversation: &str) -> String {
        let mut tokens = self.tokens.lock().unwrap();
        if let Some((token, _)) = tokens
            .iter()
            .find(|(_, c)| c.project_id == project_id && c.conversation == conversation)
        {
            return format!("http://127.0.0.1:{}/mcp/{token}", self.port);
        }
        let token = new_token(&format!("{project_id}/{conversation}"), tokens.len());
        tokens.insert(
            token.clone(),
            Caller {
                project_id: project_id.to_string(),
                conversation: conversation.to_string(),
            },
        );
        format!("http://127.0.0.1:{}/mcp/{token}", self.port)
    }

    fn caller_of(&self, token: &str) -> Option<Caller> {
        self.tokens.lock().unwrap().get(token).cloned()
    }

    /// Dépose la réponse d'une question. Sans destinataire, on ne fait rien :
    /// la question a pu expirer pendant qu'on réfléchissait.
    pub fn answer(&self, ask_id: u64, text: String) {
        if let Some(tx) = self.asks.lock().unwrap().remove(&ask_id) {
            let _ = tx.send(text);
        }
    }
}

/// La page observée n'a pas notre origine : sans cet en-tête, le navigateur
/// jette la réponse et le geste échoue sans rien dire.
fn cors<R: std::io::Read>(r: tiny_http::Response<R>) -> tiny_http::Response<R> {
    r.with_header(
        tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..])
            .expect("en-tête valide"),
    )
}

fn new_token(seed: &str, n: usize) -> String {
    // Pas de cryptographie ici : le serveur n'écoute que la boucle locale et le
    // jeton sert à séparer les projets, pas à résister à une attaque.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in seed.as_bytes().iter().chain(&n.to_le_bytes()) {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("{:016x}{:016x}", h, t ^ h)
}

/// Démarre le serveur et rend son état. Port éphémère choisi par le système.
pub fn start(app: AppHandle) -> Result<McpServer, String> {
    let server = tiny_http::Server::http("127.0.0.1:0")
        .map_err(|e| format!("serveur MCP impossible : {e}"))?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or("adresse du serveur MCP illisible")?
        .port();

    log::info!("[mcp] à l'écoute sur 127.0.0.1:{port}");

    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            // **Un fil par requête.** La boucle est sérielle : un
            // `service_start` qui attend son verdict pendant six secondes y
            // bloquerait tous les autres appels. Une requête MCP est courte et
            // rare, le coût d'un fil est sans commune mesure avec ce gel.
            let app = app.clone();
            std::thread::spawn(move || serve(&app, request));
        }
    });

    Ok(McpServer {
        port,
        tokens: Mutex::new(HashMap::new()),
        asks: Mutex::new(HashMap::new()),
        next_ask: std::sync::atomic::AtomicU64::new(1),
    })
}

/// « depuis 2 min ». Une durée, pas un horodatage : ce qu'on veut savoir d'une
/// ressource prise, c'est depuis combien de temps elle l'est.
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

fn serve(app: &AppHandle, mut request: tiny_http::Request) {
        {
            // L'agent ouvre aussi un flux GET pour les messages sortants du
            // serveur. On n'en émet aucun : on le dit franchement.
            if request.method() != &tiny_http::Method::Post {
                let _ = request.respond(tiny_http::Response::empty(405));
                return;
            }

            // Le geste d'annotation, venu du script injecté dans la page
            // observée. Il ne peut pas nous parler par IPC — Tauri l'interdit
            // aux origines distantes — donc il passe par ici, exactement comme
            // le fera une extension de navigateur.
            if request.url().starts_with("/annotate") {
                let mut body = String::new();
                let _ = std::io::Read::read_to_string(&mut request.as_reader(), &mut body);
                if let Ok(v) = serde_json::from_str::<Value>(&body) {
                    let _ = app.emit("preview://annotate", v);
                }
                let _ = request.respond(cors(tiny_http::Response::empty(204)));
                return;
            }

            let token = request
                .url()
                .trim_start_matches("/mcp/")
                .split('?')
                .next()
                .unwrap_or("")
                .to_string();

            let mut body = String::new();
            if std::io::Read::read_to_string(&mut request.as_reader(), &mut body).is_err() {
                let _ = request.respond(tiny_http::Response::empty(400));
                return;
            }

            let Ok(msg) = serde_json::from_str::<Value>(&body) else {
                let _ = request.respond(tiny_http::Response::empty(400));
                return;
            };

            // Notification : rien à répondre.
            let Some(id) = msg.get("id").cloned() else {
                let _ = request.respond(tiny_http::Response::empty(202));
                return;
            };

            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let params = msg.get("params").cloned().unwrap_or(Value::Null);

            let payload = match dispatch(app, &token, method, params) {
                Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                Err(message) => json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": -32000, "message": message }
                }),
            };

            let response = tiny_http::Response::from_string(payload.to_string()).with_header(
                tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                    .expect("en-tête valide"),
            );
            let _ = request.respond(response);
        }
}

/// Le projet ouvre-t-il ses tâches à l'agent ?
///
/// **Éteint par défaut, et c'est une transition douce assumée.** Une
/// conversation reste une conversation : on parle, l'agent fait, et le résultat
/// est dans le fil — pas rangé dans un atelier qu'on n'a pas demandé. Les
/// tâches sont un engagement de plus, on l'active quand on en veut.
///
/// Ça ne coupe que ce que l'agent peut entreprendre **de lui-même**. Tout ce
/// qui part de l'interface — lancer une tâche depuis l'atelier, résoudre des
/// captures depuis l'aperçu — continue de fonctionner : c'est l'humain qui
/// décide, et personne n'a besoin d'un outil pour ça.
pub fn tasks_enabled(app: &AppHandle, project_id: &str) -> bool {
    let store = app.state::<crate::projects::SharedStore>();
    crate::settings::settings_read(store, project_id.to_string())
        .get("tasks")
        .map(|v| v.trim() == "on")
        .unwrap_or(false)
}

fn tools(with_tasks: bool) -> Value {
    let all = all_tools();
    let Some(list) = all.as_array() else {
        return all;
    };
    if with_tasks {
        return json!(list);
    }
    // Les cinq outils de tâche portent le même préfixe. Les retirer de la liste
    // plutôt que de les refuser à l'appel : un outil annoncé puis refusé fait
    // perdre un tour et de la confiance.
    json!(list
        .iter()
        .filter(|t| {
            !t.get("name")
                .and_then(Value::as_str)
                .map(|n| n.starts_with("task"))
                .unwrap_or(false)
        })
        .cloned()
        .collect::<Vec<_>>())
}

fn all_tools() -> Value {
    json!([
        {
            "name": "services_list",
            "description": "Liste les services déclarés du projet et leur état RÉEL. Champ `ready` à trois valeurs : true = le port répond, le service est utilisable ; false = lancé mais le port ne répond pas encore, c'est le boot ; null = indéterminable, aucun port déclaré ni détecté, on ne prétend pas savoir. Champ `url` = l'adresse à laquelle joindre le service, null si aucun port n'est connu — ne la déduis pas toi-même. À utiliser avant toute supposition sur ce qui tourne.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "service_start",
            "description": "Lance une chose déclarée, par son identifiant — un SERVICE (tourne jusqu'à ce qu'on l'arrête) ou une TÂCHE (build, test, installation : elle finit, et son code de sortie est le résultat). C'est aussi ainsi qu'on demande un build. Ne jamais lancer ça par un shell : cette commande est la seule qui sache ce qui tourne déjà et quelles ressources sont prises. Elle peut répondre qu'une autre chose retient un verrou — alors RIEN n'a été lancé, et il faut attendre ou arrêter ce qui bloque. Avec `wait: true`, rend la main sur un VERDICT plutôt que tout de suite ; c'est le défaut pour une tâche, dont le résultat est tout l'intérêt.",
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
            "description": "Arrête puis relance un service.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"], "additionalProperties": false
            }
        },
        {
            "name": "ask",
            "description": "Pose une question à l'humain et ATTEND sa réponse. À utiliser dès qu'un choix t'appartiendrait sans qu'il te revienne : une convention à trancher, deux approches possibles, un doute sur l'intention. Ne devine pas et n'enchaîne pas sur une hypothèse — demande. Rend { answer, picked, free } : `picked` est l'indice de l'option choisie, `free` vaut true quand la réponse a été écrite librement plutôt que choisie.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": { "type": "string", "description": "la question, courte et sans préambule" },
                    "options": {
                        "type": "array",
                        "description": "les réponses proposées, 2 à 5. Facultatif : sans options, c'est une question ouverte.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": { "type": "string", "description": "la réponse, quelques mots" },
                                "hint": { "type": "string", "description": "ce que ce choix implique, une ligne" }
                            },
                            "required": ["label"]
                        }
                    }
                },
                "required": ["question"], "additionalProperties": false
            }
        },
        {
            "name": "tasks_list",
            "description": "Liste les tâches du projet : id, titre, état, parent. C'est la source de vérité — n'écris JAMAIS un fichier de tâche à la main, le format et le vocabulaire d'états sont tenus par ces outils.",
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
            "description": "Crée une tâche. L'identifiant et les dates sont produits par l'outil — ne les fournis pas et ne les invente pas. Le titre doit être un résumé court et lisible, pas le verbatim de la demande : la demande complète va dans `request`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "résumé court, une ligne" },
                    "request": { "type": "string", "description": "la demande complète, telle quelle" },
                    "parent": { "type": "string", "description": "id de la tâche parente, pour une sous-tâche" },
                    "domain": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "les zones du produit que la tâche touche. Choisis UNIQUEMENT parmi les identifiants listés dans la situation ; n'en invente aucun, un domaine inconnu est ignoré. Plusieurs sont normaux — une retouche touche souvent deux zones, et ce n'est pas une raison de scinder la tâche. Omets si tu ne sais pas."
                    },
                    "nature": {
                        "type": "string",
                        "enum": ["bug", "feature", "chore"],
                        "description": "ce que la tâche est. `bug` : quelque chose marchait ou devrait marcher et ne marche pas. `feature` : quelque chose de neuf. `chore` : remaniement, nettoyage, mise à jour — rien ne doit changer à l'écran. Omets si aucune ne va : mieux vaut pas classé que mal classé."
                    }
                },
                "required": ["title"], "additionalProperties": false
            }
        },
        {
            "name": "task_set_state",
            "description": "Change l'état d'une tâche. Vocabulaire fermé : en_attente (pas commencée), en_cours (tu y travailles), a_valider (fini de ton côté, l'humain doit regarder), terminee (clos — c'est l'humain qui clôt, pas toi), echouee, bloquee (tu t'arrêtes et tu poses une question : ce n'est pas un échec).",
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
            "name": "task_set_result",
            "description": "Écrit ce que tu as fait et bascule la tâche en a_valider. Trois temps, et un seul est obligatoire : ce qui a été fait, ce que tu as vu sans le faire, ce qui reste à vérifier.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "result": { "type": "string", "description": "ce qui a été fait. Factuel, cite les fichiers touchés — pas de prose." },
                    "notes": { "type": "string", "description": "ce que tu as VU SANS LE FAIRE : un problème à côté, une piste, une dette aperçue en passant. Omets s'il n'y a rien — la plupart des tâches ne signalent rien, et une note inventée coûte plus qu'elle ne rapporte." },
                    "checks": { "type": "array", "items": { "type": "string" }, "description": "ce que l'humain doit vérifier lui-même. Une action par ligne, avec le résultat attendu." }
                },
                "required": ["id", "result"], "additionalProperties": false
            }
        },
        {
            "name": "service_logs",
            "description": "Dernières lignes de sortie d'un service. Les logs complets sont aussi sur disque, dans .better-vibes/logs/<id>.log, et se lisent avec les outils de fichiers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "lines": { "type": "number", "description": "nombre de lignes finales, 80 par défaut" }
                },
                "required": ["id"], "additionalProperties": false
            }
        }
    ])
}

fn dispatch(app: &AppHandle, token: &str, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "better-vibes", "version": env!("CARGO_PKG_VERSION") }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => {
            // La liste dépend du projet : c'est lui qui dit s'il ouvre ses
            // tâches. Le jeton identifie l'appelant, comme pour `tools/call`.
            let with_tasks = app
                .state::<McpServer>()
                .caller_of(token)
                .map(|c| tasks_enabled(app, &c.project_id))
                .unwrap_or(false);
            Ok(json!({ "tools": tools(with_tasks) }))
        }
        "tools/call" => {
            let caller = app
                .state::<McpServer>()
                .caller_of(token)
                .ok_or("session inconnue")?;
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or("outil non nommé")?;
            let args = params.get("arguments").cloned().unwrap_or(Value::Null);
            call_tool(app, &caller, name, args)
        }
        other => Err(format!("méthode inconnue : {other}")),
    }
}

fn text_result(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }] })
}

fn call_tool(app: &AppHandle, caller: &Caller, name: &str, args: Value) -> Result<Value, String> {
    let project_id = caller.project_id.as_str();
    let store = app.state::<SharedStore>();
    let sup = app.state::<Supervisor>();

    let declared = services::services_read(store.clone(), project_id.to_string())?;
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
                        // `service` tourne, `task` finit — et leur succès ne se
                        // lit pas au même endroit.
                        "kind": s.kind,
                        // Les ressources exclusives : deux choses qui partagent
                        // un nom ne tourneront jamais ensemble.
                        "locks": s.locks,
                        "running": st.running,
                        // null = indéterminable, aucun port déclaré
                        "ready": st.ready,
                        // Donnée, jamais déduite : voir `url_of`.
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
                // Ce n'est pas un échec, c'est une file d'attente d'une place.
                // On dit qui bloque et depuis quand, pour que l'agent puisse
                // choisir entre attendre et arrêter l'autre.
                services::Start::Blocked { lock, by_name, since, .. } => {
                    return Ok(text_result(format!(
                        "« {} » n'a PAS été lancé : « {} » retient la ressource « {} » depuis {}. \
                         Attends qu'elle se libère, ou arrête « {} » d'abord.",
                        service.name, by_name, lock, since_ms(since), by_name
                    )))
                }
                services::Start::Started => {}
            }

            // Une tâche qu'on ne suit pas ne rend rien : demander un build sans
            // en connaître le résultat n'a pas d'objet. Le défaut suit donc la
            // nature de la chose plutôt qu'une valeur fixe.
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

            // Les dernières lignes de sortie, mais **seulement quand ça s'est
            // mal passé** : c'est là qu'elles servent, et les joindre à un
            // succès noierait le verdict.
            let tail = || {
                let all = services::service_logs(sup.clone(), project_id.to_string(), service.id.clone());
                all[all.len().saturating_sub(20)..].join("
")
            };
            let status = services::status_of(&sup, &project_id, vec![service.clone()]);
            let url = services::url_of(&service, status[0].detected_port);

            Ok(text_result(match verdict {
                // Une tâche qui se termine n'est pas une panne : son code de
                // sortie EST son résultat.
                services::Ready::Done(0) => {
                    format!("« {} » a réussi (code 0).", service.name)
                }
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
                    "« {} » s'est arrêté avant d'être prêt (code {}).

Dernières lignes :
{}",
                    service.name,
                    code.map(|c| c.to_string()).unwrap_or_else(|| "inconnu".into()),
                    tail()
                ),
                services::Ready::Timeout => format!(
                    "« {} » tourne toujours mais son port n'a pas répondu dans le délai.

                     Dernières lignes :
{}",
                    service.name,
                    tail()
                ),
                services::Ready::Unverifiable => format!(
                    "« {} » est lancé. Aucun port déclaré ni détecté : impossible de vérifier                      qu'il est prêt — je ne le prétends pas.",
                    service.name
                ),
            }))
        }

        "service_stop" => {
            let service = find(&id_arg()?)?;
            services::stop_of(app, &sup, &project_id, &service.id)?;
            Ok(text_result(format!("« {} » arrêté.", service.name)))
        }

        "service_restart" => {
            let service = find(&id_arg()?)?;
            services::stop_of(app, &sup, &project_id, &service.id)?;
            match services::start_of(app, &store, &sup, &project_id, service.clone())? {
                services::Start::Started => {
                    Ok(text_result(format!("« {} » relancé.", service.name)))
                }
                // L'arrêt a bien eu lieu : le dire, sinon l'agent croit que
                // rien n'a bougé alors que le service n'est plus là.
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

        "service_logs" => {
            let id = id_arg()?;
            find(&id)?;
            let n = args.get("lines").and_then(Value::as_u64).unwrap_or(80) as usize;
            let all = services::service_logs(sup.clone(), project_id.to_string(), id);
            let tail = all[all.len().saturating_sub(n)..].join("\n");
            Ok(text_result(if tail.is_empty() {
                "aucune sortie".into()
            } else {
                tail
            }))
        }

        // --- la question
        //
        // Bloquante, et c'est le but : l'agent s'arrête vraiment. Ça n'est
        // possible que parce que chaque requête a son fil — sinon le serveur
        // entier attendrait avec lui.
        "ask" => {
            let question = args
                .get("question")
                .and_then(Value::as_str)
                .ok_or("paramètre `question` manquant")?;
            let options = args.get("options").cloned().unwrap_or(json!([]));

            let server = app.state::<McpServer>();
            let ask_id = server
                .next_ask
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            server.asks.lock().unwrap().insert(ask_id, tx);

            let _ = app.emit(
                "acp://ask",
                json!({
                    "conversation": caller.conversation,
                    "askId": ask_id,
                    "question": question,
                    "options": options,
                }),
            );

            // Long, parce qu'on attend un humain qui a le droit d'aller boire
            // un café. Mais borné : une question oubliée ne doit pas tenir un
            // agent en vie indéfiniment.
            // La réponse dit **comment** elle a été donnée. Une chaîne nue ne
            // distinguait pas un clic d'une frappe : sur plusieurs questions
            // d'affilée, plus rien ne rappelait à laquelle on répondait, ni si
            // « Section dans la tâche » était un des choix ou une idée à soi.
            match rx.recv_timeout(std::time::Duration::from_secs(1800)) {
                Ok(answer) => Ok(text_result(answer)),
                Err(_) => {
                    server.asks.lock().unwrap().remove(&ask_id);
                    Err("pas de réponse — la question est restée sans suite.".into())
                }
            }
        }

        // --- tâches
        //
        // Une seule porte d'écriture. Le format du fichier et le vocabulaire
        // d'états ne sont donc jamais reconstitués de mémoire.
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
                            crate::tasks::TaskState::Terminee | crate::tasks::TaskState::Echouee
                        )
                })
                .map(|t| {
                    json!({
                        "id": t.id, "title": t.title, "state": t.state.as_str(),
                        "parent": t.parent, "updated": t.updated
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
            let task = crate::tasks::create_of(
                app,
                &store,
                project_id,
                title,
                args.get("request").and_then(Value::as_str).map(str::to_string),
                args.get("parent").and_then(Value::as_str).map(str::to_string),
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
            )?;
            Ok(text_result(format!(
                "Tâche créée : {} — « {} », en_attente.",
                task.id, task.title
            )))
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

/// Rend la réponse de l'humain à une question posée par `ask`.
///
/// `picked` est l'indice de l'option choisie, absent quand la réponse a été
/// écrite. C'est cette différence que l'agent ne pouvait pas voir.
#[tauri::command]
pub fn ask_answer(app: AppHandle, ask_id: u64, answer: String, picked: Option<usize>) {
    let payload = json!({
        "answer": answer,
        "picked": picked,
        "free": picked.is_none(),
    });
    app.state::<McpServer>().answer(ask_id, payload.to_string());
}
