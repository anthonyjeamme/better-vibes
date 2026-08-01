//! Services d'un projet : ce qu'on peut lancer, et le superviseur qui les tient.
//!
//! Charte, invariant 6 — **rien ne s'exécute hors d'un poste**. Une autorité
//! unique possède les processus, leurs ports, leurs logs et leur état. Un agent
//! ne lance jamais un serveur lui-même : il demande ici.
//!
//! La définition des services vit dans `<projet>/.better-vibes/services.json`,
//! donc versionnée avec le projet (§6). L'état d'exécution, lui, est en mémoire :
//! ce qui tourne n'est pas une donnée du repo.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "services.json";
const LOG_CAP: usize = 400;

/// Ce qu'une chose lançable **est**, et donc ce que « réussir » veut dire pour
/// elle.
///
/// Une seule forme servait aux trois, et ça produisait une information fausse :
/// un build qui se termine bien est un processus qui meurt, donc il était
/// rapporté comme mort avant d'être prêt.
///
/// Trois natures, et la troisième n'est pas un raffinement de la deuxième.
///
/// `Build` et `Check` partagent la même mécanique — elles finissent, leur code
/// de sortie est leur résultat — mais elles ne sont pas la même chose :
///
/// - un **build produit un artefact** qu'on utilise ensuite. On le lance parce
///   qu'on veut ce qu'il fabrique ;
/// - une **vérification ne produit qu'un verdict**. On la lance pour savoir,
///   pas pour obtenir.
///
/// D'où leur place très différente dans une journée : on regarde ses serveurs
/// en permanence, ses builds de temps en temps, et ses vérifications presque
/// jamais — ce sont les agents qui les font tourner. Une seule liste à plat
/// mettait au même niveau ce qu'on ouvre vingt fois par jour et ce qu'on ne
/// regarde qu'en cas de doute.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Tourne jusqu'à ce qu'on l'arrête. Sa réussite est **un port qui
    /// répond** ; sa mort est un échec.
    #[default]
    Service,
    /// Finit, et **laisse quelque chose derrière elle** : un exécutable, un
    /// dossier `dist`, des dépendances installées.
    Build,
    /// Finit, et ne laisse **qu'une réponse** : tests, typecheck, lint.
    Check,
}

impl Kind {
    /// Est-ce que ça se termine tout seul ? C'est la seule question que la
    /// mécanique pose — le reste est une affaire d'attention.
    pub fn finishes(self) -> bool {
        !matches!(self, Kind::Service)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub id: String,
    pub name: String,
    /// Dossier de lancement, relatif à la racine du projet. Vide = la racine.
    #[serde(default)]
    pub dir: String,
    pub command: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub kind: Kind,
    /// Les ressources exclusives que ce lancement retient, nommées à la main.
    ///
    /// C'est la réponse déclarative à « qu'est-ce qui peut tourner en même
    /// temps ». Deux choses qui partagent un nom se sérialisent ; deux choses
    /// qui n'en partagent aucun tournent en parallèle sans qu'on y pense. Les
    /// noms sont libres et n'ont de sens que dans le projet : `target` pour le
    /// verrou de cargo, `node_modules:app` pour un dossier d'installation.
    ///
    /// **On ne les devine pas.** Le §10 dit quels sont les vrais conflits sur
    /// ce projet-ci ; un autre projet en aura d'autres. Deviner produirait des
    /// sérialisations fantômes qu'on ne pourrait pas expliquer.
    #[serde(default)]
    pub locks: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct ServiceFile {
    #[serde(default)]
    pub services: Vec<Service>,
}

/// État d'exécution, rendu à l'interface.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub id: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub started_at: Option<i64>,
    /// Code de sortie du dernier arrêt, s'il s'est terminé seul.
    pub last_exit: Option<i32>,
    /// Le port répond-il ?
    /// `None` = on ne peut pas savoir (aucun port connu) — on ne prétend pas.
    /// `Some(false)` = démarrage en cours. `Some(true)` = prêt.
    pub ready: Option<bool>,
    /// Port lu dans la sortie du service, quand il n'était pas déclaré.
    pub detected_port: Option<u16>,
}

/// L'adresse à laquelle joindre le service, quand elle est connaissable.
///
/// L'agent la déduisait — « port 3000, donc `http://localhost:3000` ». Ça marche
/// jusqu'au jour où ça ne marche pas, et c'est précisément l'information qu'il
/// veut transmettre à l'humain ou passer à un navigateur : la deviner n'est pas
/// acceptable pour ça.
pub fn url_of(service: &Service, detected: Option<u16>) -> Option<String> {
    // Même ordre que pour le sondage, et pour la même raison : l'adresse qu'on
    // transmet doit être celle où le service écoute vraiment, pas celle où on
    // avait prévu qu'il écoute.
    detected
        .or(service.port)
        .map(|p| format!("http://localhost:{p}"))
}

/// Ce qu'un démarrage a **vraiment** donné.
///
/// Un `service_start` qui rend la main tout de suite oblige l'appelant à
/// sonder en boucle, chaque sondage étant un aller-retour complet. Pire : les
/// trois issues — prêt, mort au boot, trop lent — sont indiscernables sans
/// verdict, donc un échec ressemble à de la lenteur jusqu'au bout du délai.
pub enum Ready {
    /// Service : le port répond.
    Ready,
    /// Service : le processus est mort avant d'être prêt.
    Failed(Option<i32>),
    /// **Tâche** : elle est allée au bout. `0` est une réussite — c'est tout
    /// l'objet de la distinction, une tâche qui se termine n'est pas une panne.
    Done(i32),
    /// Toujours vivant, toujours muet, délai écoulé.
    Timeout,
    /// Lancé, mais aucun port à sonder : on ne prétend pas savoir.
    Unverifiable,
}

/// Combien de temps on laisse à un service sans port déclaré pour en annoncer
/// un dans sa sortie. Au-delà, il n'en aura pas : attendre le délai complet
/// pour ça ferait payer une minute à un service qui va très bien.
const PORT_GRACE: Duration = Duration::from_secs(3);

/// Attend un verdict. **Jamais sur le fil principal** — c'est une attente.
pub fn wait_ready(
    sup: &Supervisor,
    project_id: &str,
    service: &Service,
    timeout: Duration,
) -> Ready {
    let start = Instant::now();
    loop {
        let mut st = status_of(sup, project_id, vec![service.clone()]);
        let st = st.remove(0);

        // Une tâche ne se juge que sur sa fin. Passer par le test de port lui
        // ferait rendre « mort avant d'être prêt » pour un build réussi — le
        // défaut qu'on répare ici.
        if service.kind.finishes() {
            if !st.running {
                return Ready::Done(st.last_exit.unwrap_or(-1));
            }
            if start.elapsed() >= timeout {
                return Ready::Timeout;
            }
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }

        if !st.running {
            return Ready::Failed(st.last_exit);
        }
        match st.ready {
            Some(true) => return Ready::Ready,
            Some(false) => {}
            None if start.elapsed() >= PORT_GRACE => return Ready::Unverifiable,
            None => {}
        }
        if start.elapsed() >= timeout {
            return Ready::Timeout;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Un processus vivant ne veut pas dire un serveur prêt : un `vite` met une
/// seconde, un build Rust plusieurs minutes. La seule vérité vérifiable, c'est
/// que le port accepte une connexion.
fn port_answers(port: u16) -> bool {
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(150)).is_ok()
}

struct Running {
    child: Child,
    started_at: i64,
    /// Ce que ce lancement retient, et son nom pour pouvoir le dire.
    ///
    /// **Les verrous vivent ici et nulle part ailleurs.** Un registre séparé
    /// se désynchronise dès qu'un processus meurt d'une façon qu'on n'a pas
    /// prévue ; porté par l'entrée, un verrou est relâché exactement quand
    /// elle disparaît — arrêt demandé, mort constatée, fermeture de l'app.
    /// Il ne peut pas fuir.
    locks: Vec<String>,
    name: String,
}

/// Qui retient quoi. `None` si la ressource est libre.
fn holder<'a>(
    running: &'a HashMap<String, Running>,
    project_id: &str,
    lock: &str,
    except: &str,
) -> Option<(&'a str, &'a Running)> {
    running.iter().find_map(|(k, r)| {
        let (owner, id) = k.split_once(':')?;
        (owner == project_id && k != except && r.locks.iter().any(|l| l == lock))
            .then_some((id, r))
    })
}

/// Ce qu'un départ a donné. **Un refus n'est pas une erreur** : « ça tourne
/// déjà » et « la ressource est prise » sont des états du monde, que l'appelant
/// doit pouvoir montrer plutôt que traiter comme une panne.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum Start {
    Started,
    /// Cette chose-là tourne déjà.
    AlreadyRunning,
    /// Une autre tient une ressource dont celle-ci a besoin.
    Blocked {
        lock: String,
        by_id: String,
        by_name: String,
        /// Depuis quand, pour pouvoir dire « depuis deux minutes ».
        since: i64,
    },
}

/// Constate les morts et libère ce qu'elles retenaient.
///
/// Appelé avant toute décision : un verrou tenu par un processus déjà mort
/// bloquerait tout le monde jusqu'au prochain sondage de l'interface.
fn reap(running: &mut HashMap<String, Running>, exits: &mut HashMap<String, i32>) {
    let dead: Vec<(String, i32)> = running
        .iter_mut()
        .filter_map(|(k, r)| match r.child.try_wait() {
            Ok(Some(status)) => Some((k.clone(), status.code().unwrap_or(-1))),
            _ => None,
        })
        .collect();
    for (k, code) in dead {
        running.remove(&k);
        exits.insert(k, code);
    }
}

#[derive(Default)]
pub struct Supervisor {
    running: Mutex<HashMap<String, Running>>,
    /// Dernier code de sortie observé, par clé.
    exits: Mutex<HashMap<String, i32>>,
    /// Logs conservés après l'arrêt, pour pouvoir lire ce qui a cassé.
    logs: Mutex<HashMap<String, Arc<Mutex<Vec<String>>>>>,
    /// Port **observé** dans la sortie du service, par clé.
    ///
    /// Beaucoup d'outils n'écrivent leur port nulle part dans la config : Next,
    /// Vite et consorts l'annoncent au démarrage. Plutôt que de le deviner —
    /// l'analyseur a interdiction d'inventer — ou de le faire saisir à la main,
    /// on le lit là où il est vrai.
    detected: Mutex<HashMap<String, Arc<Mutex<Option<u16>>>>>,
}

/// Repère `http://localhost:3000` ou `http://127.0.0.1:5173` dans une ligne.
fn sniff_port(line: &str) -> Option<u16> {
    for host in ["localhost:", "127.0.0.1:", "0.0.0.0:"] {
        if let Some(i) = line.find(host) {
            let rest = &line[i + host.len()..];
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if let Ok(port) = digits.parse::<u16>() {
                if port > 0 {
                    return Some(port);
                }
            }
        }
    }
    None
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn key(project_id: &str, service_id: &str) -> String {
    format!("{project_id}:{service_id}")
}

fn project_root(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))
}

fn file_path(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    Ok(project_root(store, project_id)?.join(DIR).join(FILE))
}

// -------------------------------------------------------------- définition

/// Lecture interne, appelable depuis un autre module — la commande n'est
/// qu'une façade dessus.
pub fn read(store: &SharedStore, project_id: &str) -> Result<Vec<Service>, String> {
    let path = file_path(store, project_id)?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<ServiceFile>(&raw)
            .map(|f| f.services)
            .map_err(|e| format!("services.json illisible : {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("cannot read: {e}")),
    }
}

#[tauri::command]
pub fn services_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Service>, String> {
    read(&store, &project_id)
}

#[tauri::command]
pub fn services_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    services: Vec<Service>,
) -> Result<(), String> {
    let path = file_path(&store, &project_id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let raw = serde_json::to_string_pretty(&ServiceFile { services })
        .map_err(|e| format!("cannot serialise: {e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("cannot write: {e}"))
}

// ---------------------------------------------------------------- analyse

/// Modèle de l'analyse.
/// Haiku a été essayé : trop juste, il a manqué un sous-projet entier sur un
/// dépôt à plusieurs racines. L'exhaustivité prime ici, parce qu'un service
/// oublié est invisible — l'humain ne peut pas promouvoir ce qu'on ne lui
/// montre pas, alors qu'une proposition en trop coûte un clic.
const ANALYZE_MODEL: &str = "sonnet";

const ANALYZE_PROMPT: &str = r#"Analyse ce projet et identifie TOUT ce qui est lançable, de deux natures :

- `kind: "service"` — ça TOURNE jusqu'à ce qu'on l'arrête : serveurs de développement, applications, sites, workers. Sa réussite est un port qui répond.
- `kind: "build"` — ça FINIT en laissant quelque chose derrière : compilation, bundle, `dist`, exécutable, migration appliquée. On le lance parce qu'on veut ce qu'il fabrique.
- `kind: "check"` — ça FINIT en ne laissant qu'une réponse : tests, typecheck, lint, audit. On le lance pour savoir, pas pour obtenir.

`build` et `check` n'ont jamais de port. Dans le doute entre les deux, demande-toi si la commande **produit un fichier qu'on utilisera ensuite** : oui → `build`, non → `check`.

Méthode, dans cet ordre :
1. liste RÉCURSIVEMENT les fichiers de configuration du dépôt — `package.json`, `Cargo.toml`, `Makefile`, `docker-compose*`, `*.csproj`, `pyproject.toml` — sans t'arrêter à la racine, et en ignorant `node_modules`, `target`, `dist`, `build`, `.git` ;
2. un dépôt contient souvent PLUSIEURS sous-projets côte à côte (un site, une application, une API) : traite chacun séparément ;
3. pour chacun, ouvre le fichier et lis les scripts réellement définis.

Règles :
- appuie-toi UNIQUEMENT sur des fichiers réels ;
- n'invente aucune commande : si tu n'es pas certain, n'inclus pas le service ;
- mais n'omets pas un sous-projet parce qu'il est imbriqué : un oubli est invisible pour l'utilisateur ;
- `dir` est le chemin RELATIF à la racine du projet depuis lequel la commande doit être lancée (chaîne vide pour la racine) ;
- `port` uniquement si tu le lis quelque part, sinon null ; toujours null pour un `build` ou un `check` ;
- `id` en kebab-case, court et stable.

`locks` déclare les ressources EXCLUSIVES qu'un lancement retient : deux choses qui partagent un nom ne tourneront jamais en même temps. N'en mets que si le conflit est RÉEL et vérifiable dans les fichiers :
- `"target"` pour tout ce qui appelle cargo dans la même racine Rust — cargo pose un verrou sur `target/` ;
- `"port:3000"` quand deux commandes déclarent le même port ;
- laisse `[]` si tu n'es sûr de rien. Un verrou inventé sérialise du travail qui pouvait aller en parallèle, et personne ne comprendra pourquoi.

Réponds UNIQUEMENT avec un bloc ```json, sans aucun texte avant ni après :

```json
{"services":[
  {"id":"website","name":"Site vitrine","dir":"website","command":"pnpm dev","port":3000,"kind":"service","locks":[],"description":"une phrase"},
  {"id":"build-rust","name":"Build Rust","dir":"src-tauri","command":"cargo build","port":null,"kind":"build","locks":["target"],"description":"une phrase"},
  {"id":"typecheck","name":"Typecheck","dir":"app","command":"tsc --noEmit","port":null,"kind":"check","locks":[],"description":"une phrase"}
]}
```"#;

/// Extrait le premier objet JSON d'une réponse, avec ou sans clôture markdown.
fn extract_json(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end > start {
        Some(&text[start..=end])
    } else {
        None
    }
}

/// Demande à un agent jetable ce qu'on peut lancer.
/// Ne modifie rien : la proposition revient à l'interface, l'humain promeut
/// (charte §1).
///
/// `async` + `spawn_blocking` : une commande Tauri **synchrone** s'exécute sur
/// le thread principal, donc une analyse de plusieurs minutes gelait toute la
/// fenêtre. Le travail bloquant part sur un fil dédié.
#[tauri::command]
pub async fn services_analyze(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Service>, String> {
    // Le verrou est relâché avant toute attente : rien ne doit être tenu
    // pendant les minutes d'analyse.
    let cwd = {
        let root = project_root(&store, &project_id)?;
        root.to_string_lossy().to_string()
    };

    // Haiku suffit : c'est de l'extraction dans des fichiers de configuration,
    // pas du raisonnement. Et la proposition passe de toute façon devant
    // l'humain avant d'être retenue (charte §1), donc une erreur coûte un clic.
    let handle = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "services",
            ANALYZE_PROMPT,
            Some(ANALYZE_MODEL),
            std::time::Duration::from_secs(300),
        )
    })
    .await
    .map_err(|e| format!("analyse interrompue : {e}"))??;

    let raw = extract_json(&answer)
        .ok_or_else(|| format!("unusable answer from the agent:\n{answer}"))?;

    serde_json::from_str::<ServiceFile>(raw)
        .map(|f| f.services)
        .map_err(|e| format!("proposition illisible ({e}) :\n{raw}"))
}

// -------------------------------------------------------------- exécution

/// **`async` obligatoire.** Cette commande ouvre une connexion TCP par service
/// pour savoir si son port répond, avec 150 ms d'attente chacune — et
/// l'interface l'appelle **toutes les 2,5 secondes**. Synchrone, c'était un
/// gel du fil principal deux fois par seconde en moyenne.
#[tauri::command]
pub async fn services_status(
    app: tauri::AppHandle,
    project_id: String,
    services: Vec<Service>,
) -> Result<Vec<ServiceStatus>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sup = app.state::<Supervisor>();
        status_of(&sup, &project_id, services)
    })
    .await
    .map_err(|e| format!("reading service state was interrupted: {e}"))
}

pub fn status_of(
    sup: &Supervisor,
    project_id: &str,
    services: Vec<Service>,
) -> Vec<ServiceStatus> {
    let mut running = sup.running.lock().unwrap();
    let mut exits = sup.exits.lock().unwrap();

    // Un processus peut être mort sans qu'on l'ait demandé : on le constate ici
    // plutôt que de maintenir un fil de surveillance.
    reap(&mut running, &mut exits);

    services
        .into_iter()
        .map(|service| {
            let id = service.id;
            let k = key(project_id, &id);

            let detected = sup
                .detected
                .lock()
                .unwrap()
                .get(&k)
                .and_then(|cell| *cell.lock().unwrap());
            // **Le port observé prime sur le port déclaré**, et l'inverse était
            // un défaut. Le déclaré est une intention, l'observé est un fait :
            // quand Vite ou Next se rabat sur 3001 parce que 3000 est pris,
            // sonder 3000 fait répondre *quelqu'un d'autre* — on annonçait
            // « prêt » et on donnait l'adresse du voisin.
            let effective = detected.or(service.port);

            match running.get(&k) {
                Some(r) => ServiceStatus {
                    id,
                    running: true,
                    pid: Some(r.child.id()),
                    started_at: Some(r.started_at),
                    last_exit: None,
                    ready: effective.map(port_answers),
                    detected_port: detected,
                },
                None => ServiceStatus {
                    id,
                    running: false,
                    pid: None,
                    started_at: None,
                    last_exit: exits.get(&k).copied(),
                    ready: None,
                    detected_port: None,
                },
            }
        })
        .collect()
}

/// Manque-t-il les dépendances ? Si oui, rend le service d'installation à
/// lancer — un service comme un autre, donc supervisé, journalisé, arrêtable.
///
/// Préparer l'environnement est le travail du **poste**, pas de l'agent : c'est
/// mécanique, déterministe, et ça n'a rien à faire dans une conversation. Mais
/// ça touche au réseau et au disque, donc on ne le déclenche jamais tout seul.
#[tauri::command]
pub fn service_install_plan(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    service: Service,
) -> Result<Option<Service>, String> {
    let root = project_root(&store, &project_id)?;
    let cwd = if service.dir.trim().is_empty() {
        root
    } else {
        root.join(service.dir.trim())
    };

    if !cwd.join("package.json").is_file() || cwd.join("node_modules").is_dir() {
        return Ok(None);
    }

    // Le gestionnaire se déduit du fichier de verrouillage, pas d'une
    // préférence : c'est celui avec lequel le projet a été construit.
    let command = if cwd.join("pnpm-lock.yaml").is_file() {
        "pnpm install"
    } else if cwd.join("yarn.lock").is_file() {
        "yarn install"
    } else if cwd.join("bun.lockb").is_file() || cwd.join("bun.lock").is_file() {
        "bun install"
    } else {
        "npm install"
    };

    // **L'installation appartient au dossier, pas au service.** Trois services
    // dans `app/` partagent un seul `node_modules` : les nommer d'après leur
    // appelant en fabriquait trois, donc trois installations concurrentes — et
    // le §10 dit qu'elles se corrompent l'une l'autre. Une seule identité par
    // dossier, et le verrou pour ce que l'identité ne couvre pas.
    let dir = service.dir.trim().trim_matches(['/', '\\']).to_string();
    let slug: String = if dir.is_empty() {
        "racine".into()
    } else {
        dir.chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect()
    };

    Ok(Some(Service {
        id: format!("install--{slug}"),
        name: format!("Dépendances · {}", if dir.is_empty() { "racine" } else { &dir }),
        command: command.to_string(),
        port: None,
        description: String::new(),
        kind: Kind::Build,
        locks: vec![format!("node_modules:{slug}")],
        dir,
    }))
}

/// **`async` obligatoire.** Lancer un service crée un processus et prépare ses
/// fichiers de log.
#[tauri::command]
pub async fn service_start(
    app: AppHandle,
    project_id: String,
    service: Service,
) -> Result<Start, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<SharedStore>();
        let sup = app.state::<Supervisor>();
        start_of(&app, &store, &sup, &project_id, service)
    })
    .await
    .map_err(|e| format!("lancement interrompu : {e}"))?
}

pub fn start_of(
    app: &AppHandle,
    store: &SharedStore,
    sup: &Supervisor,
    project_id: &str,
    service: Service,
) -> Result<Start, String> {
    let k = key(&project_id, &service.id);

    /// Ce qui interdit de partir, s'il y a quelque chose. Sous verrou tenu par
    /// l'appelant : le constat et la réservation doivent être indivisibles.
    fn refusal(
        running: &HashMap<String, Running>,
        project_id: &str,
        k: &str,
        locks: &[String],
    ) -> Option<Start> {
        if running.contains_key(k) {
            return Some(Start::AlreadyRunning);
        }
        locks.iter().find_map(|lock| {
            holder(running, project_id, lock, k).map(|(by_id, r)| Start::Blocked {
                lock: lock.clone(),
                by_id: by_id.to_string(),
                by_name: r.name.clone(),
                since: r.started_at,
            })
        })
    }

    // Premier examen, avant de lancer quoi que ce soit : dans le cas courant il
    // évite un processus créé pour rien. Il ne suffit pas — voir plus bas.
    {
        let mut running = sup.running.lock().unwrap();
        let mut exits = sup.exits.lock().unwrap();
        reap(&mut running, &mut exits);
        if let Some(state) = refusal(&running, project_id, &k, &service.locks) {
            return Ok(state);
        }
    }

    let root_for_logs = project_root(&store, &project_id)?;
    let cwd = if service.dir.trim().is_empty() {
        root_for_logs.clone()
    } else {
        root_for_logs.join(service.dir.trim())
    };
    if !cwd.is_dir() {
        return Err(format!("dossier introuvable : {}", cwd.display()));
    }

    let mut cmd = shell_command(&service.command);
    cmd.current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("lancement impossible : {e}"))?;
    crate::jobs::adopt(&child);

    // Les tuyaux sont détachés **avant** la réservation : l'enfant part ensuite
    // dans la carte, et on ne peut plus rien lui prendre. Le noyau tamponne ce
    // qu'il écrit entre-temps, donc rien ne se perd.
    let out = child.stdout.take();
    let err = child.stderr.take();

    // Deuxième examen, et c'est lui qui compte : le constat et l'inscription
    // ont lieu sous le **même** verrou, donc rien ne peut s'intercaler entre
    // « la ressource est libre » et « je la retiens ». Sans ça, deux départs
    // simultanés passaient tous les deux.
    //
    // Le prix est un processus lancé puis tué, dans le cas rare où l'on perd la
    // course. C'est sans conséquence : on le tue avant qu'il ait rien fait, et
    // cargo comme pnpm prennent de toute façon leur propre verrou.
    // En cas de perte, l'enfant nous est **rendu** plutôt que laissé dans la
    // carte : aller l'y rechercher par sa clé tuerait celui qui tient déjà la
    // place, pas le nôtre.
    let lost: Option<(Start, Child)> = {
        let mut running = sup.running.lock().unwrap();
        let mut exits = sup.exits.lock().unwrap();
        reap(&mut running, &mut exits);

        match refusal(&running, project_id, &k, &service.locks) {
            Some(state) => Some((state, child)),
            None => {
                exits.remove(&k);
                running.insert(
                    k.clone(),
                    Running {
                        child,
                        started_at: now_ms(),
                        locks: service.locks.clone(),
                        name: service.name.clone(),
                    },
                );
                None
            }
        }
    };

    // Hors du verrou : `kill_tree` attend `taskkill`, et le §10 interdit de
    // tenir un verrou partagé pendant une opération longue.
    if let Some((state, mut child)) = lost {
        kill_tree(&mut child);
        return Ok(state);
    }

    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let file = prepare_log_file(&root_for_logs, &service.id);
    let detected: Arc<Mutex<Option<u16>>> = Arc::new(Mutex::new(None));

    // Les logs sont une source de preuve (charte §3) : en mémoire pour
    // l'affichage immédiat, sur disque pour tout le reste.
    if let Some(out) = out {
        pipe_into(
            BufReader::new(out),
            logs.clone(),
            file.clone(),
            detected.clone(),
            app.clone(),
            k.clone(),
        );
    }
    if let Some(err) = err {
        pipe_into(
            BufReader::new(err),
            logs.clone(),
            file,
            detected.clone(),
            app.clone(),
            k.clone(),
        );
    }

    sup.detected.lock().unwrap().insert(k.clone(), detected);
    sup.logs.lock().unwrap().insert(k, logs);

    let _ = app.emit("service://changed", &project_id);
    Ok(Start::Started)
}

/// **`async` obligatoire.** L'arrêt passe par `taskkill /T`, donc un
/// sous-processus qu'on attend.
#[tauri::command]
pub async fn service_stop(
    app: AppHandle,
    project_id: String,
    service_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sup = app.state::<Supervisor>();
        stop_of(&app, &sup, &project_id, &service_id)
    })
    .await
    .map_err(|e| format!("stopping was interrupted: {e}"))?
}

pub fn stop_of(
    app: &AppHandle,
    sup: &Supervisor,
    project_id: &str,
    service_id: &str,
) -> Result<(), String> {
    let k = key(&project_id, &service_id);
    if let Some(mut r) = sup.running.lock().unwrap().remove(&k) {
        kill_tree(&mut r.child);
    }
    let _ = app.emit("service://changed", &project_id);
    Ok(())
}

#[tauri::command]
pub fn service_logs(
    sup: tauri::State<'_, Supervisor>,
    project_id: String,
    service_id: String,
) -> Vec<String> {
    let k = key(&project_id, &service_id);
    sup.logs
        .lock()
        .unwrap()
        .get(&k)
        .map(|l| l.lock().unwrap().clone())
        .unwrap_or_default()
}

/// Tout couper — appelé à la fermeture de l'application.
/// Aucun service ne survit à l'app (invariant 6).
pub fn shutdown(sup: &Supervisor) {
    let mut running = sup.running.lock().unwrap();
    for (_, mut r) in running.drain() {
        kill_tree(&mut r.child);
    }
}

// ------------------------------------------------------------------ interne

fn shell_command(command: &str) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("cmd");
        c.args(["/C", command]).creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        c
    }
    #[cfg(not(windows))]
    {
        let mut c = Command::new("sh");
        c.args(["-lc", command]);
        c
    }
}

fn pipe_into(
    reader: impl BufRead + Send + 'static,
    logs: Arc<Mutex<Vec<String>>>,
    file: Option<Arc<Mutex<std::fs::File>>>,
    detected: Arc<Mutex<Option<u16>>>,
    app: AppHandle,
    k: String,
) {
    std::thread::spawn(move || {
        for line in reader.lines().map_while(Result::ok) {
            if detected.lock().unwrap().is_none() {
                if let Some(port) = sniff_port(&line) {
                    *detected.lock().unwrap() = Some(port);
                    log::info!("[service {k}] port observé : {port}");
                }
            }
            {
                let mut guard = logs.lock().unwrap();
                if guard.len() >= LOG_CAP {
                    guard.remove(0);
                }
                guard.push(line.clone());
            }
            // Le fichier est le vrai support : un agent le lit et le filtre
            // avec ses propres outils, et il survit à l'arrêt de l'app.
            if let Some(f) = &file {
                use std::io::Write;
                let mut f = f.lock().unwrap();
                let _ = writeln!(f, "{line}");
            }
        }
        let _ = app.emit("service://ended", &k);
    });
}

/// `<projet>/.better-vibes/logs/<service>.log`
///
/// Dans le projet pour que l'agent y accède par un chemin relatif naturel, mais
/// **hors de git** : c'est de la sortie d'exécution, pas de l'état de travail.
fn prepare_log_file(root: &Path, service_id: &str) -> Option<Arc<Mutex<std::fs::File>>> {
    let dir = root.join(DIR).join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    crate::projects::ensure_ignore(root);

    let path = dir.join(format!("{service_id}.log"));
    // Un lancement écrase le précédent, mais on garde le run d'avant : c'est
    // souvent celui qui a planté qu'on veut relire.
    if path.exists() {
        let _ = std::fs::rename(&path, dir.join(format!("{service_id}.prev.log")));
    }

    std::fs::File::create(&path).ok().map(|f| Arc::new(Mutex::new(f)))
}

/// Tuer le parent ne suffit pas : un `pnpm dev` lance vite, qui lance node.
/// Sans l'arbre entier on accumule des serveurs fantômes qui squattent les
/// ports — on l'a vécu trois fois pendant la construction de cette app.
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
    let _ = child.kill();
    let _ = child.wait();
}
