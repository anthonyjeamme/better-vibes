//! A project's services: what can be launched, and the supervisor holding them.
//!
//! Charter, invariant 6 — **nothing runs outside a workshop**. One authority
//! owns the processes, their ports, their logs and their state. An agent never
//! starts a server itself: it asks here.
//!
//! Service definitions live in `<project>/.better-vibes/services.json`, so
//! versioned with the project (§6). Run state, on the other hand, is in memory:
//! what is running is not repository data.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::projects::SharedStore;
use crate::held::held;

const DIR: &str = ".better-vibes";
const FILE: &str = "services.json";
const LOG_CAP: usize = 400;

/// What a launchable thing **is**, and therefore what “succeeding” means for
/// it.
///
/// A single shape served all three, and that produced false information: a
/// build that finishes well is a process that dies, so it was reported as dead
/// before being ready.
///
/// Three natures, and the third isn't a refinement of the second.
///
/// `Build` and `Check` share the same mechanics — they finish, their exit code
/// is their result — but they are not the same thing:
///
/// - a **build produces an artefact** you use afterwards. You run it because
///   you want what it makes;
/// - a **check produces only a verdict**. You run it to know, not to obtain.
///
/// Hence their very different place in a day: you watch your servers all the
/// time, your builds now and then, and your checks almost never — agents are
/// the ones running those. A single flat list put what you open twenty times a
/// day on the same level as what you only look at when in doubt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Runs until stopped. Its success is **a port that answers**; its death is
    /// a failure.
    #[default]
    Service,
    /// Finishes, and **leaves something behind**: an executable, a `dist`
    /// folder, installed dependencies.
    Build,
    /// Finishes, and leaves **only an answer**: tests, typecheck, lint.
    Check,
}

impl Kind {
    /// Does it end on its own? That's the only question the mechanics ask — the
    /// rest is a matter of attention.
    pub fn finishes(self) -> bool {
        !matches!(self, Kind::Service)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub id: String,
    pub name: String,
    /// Launch folder, relative to the project root. Empty = the root.
    #[serde(default)]
    pub dir: String,
    pub command: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub kind: Kind,
    /// The exclusive resources this launch holds, named by hand.
    ///
    /// It's the declarative answer to “what can run at the same time”. Two
    /// things sharing a name serialise; two things sharing none run in parallel
    /// without anyone thinking about it. The names are free-form and only mean
    /// something within the project: `target` for cargo's lock,
    /// `node_modules:app` for an install folder.
    ///
    /// **We don't guess them.** §10 says what the real conflicts on this project
    /// are; another project will have others. Guessing would produce phantom
    /// serialisations nobody could explain.
    #[serde(default)]
    pub locks: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct ServiceFile {
    #[serde(default)]
    pub services: Vec<Service>,
}

/// Run state, returned to the interface.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub id: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub started_at: Option<i64>,
    /// Exit code of the last stop, if it ended on its own.
    pub last_exit: Option<i32>,
    /// Does the port answer?
    /// `None` = we can't know (no known port) — we don't pretend.
    /// `Some(false)` = starting. `Some(true)` = ready.
    pub ready: Option<bool>,
    /// Port read from the service's output, when it wasn't declared.
    pub detected_port: Option<u16>,
}

/// The address to reach the service at, when it is knowable.
///
/// The agent used to infer it — “port 3000, so `http://localhost:3000`”. That
/// works until the day it doesn't, and this is precisely the information it
/// wants to pass to the human or hand to a browser: guessing isn't acceptable
/// for that.
pub fn url_of(service: &Service, detected: Option<u16>) -> Option<String> {
    // Same order as for probing, and for the same reason: the address we pass on
    // must be the one the service really listens on, not the one we planned for
    // it.
    detected
        .or(service.port)
        .map(|p| format!("http://localhost:{p}"))
}

/// What a start **really** gave.
///
/// A `service_start` that returns immediately forces the caller to poll in a
/// loop, each poll being a full round trip. Worse: the three outcomes — ready,
/// died at boot, too slow — are indistinguishable without a verdict, so a
/// failure looks like slowness until the timeout runs out.
pub enum Ready {
    /// Service: the port answers.
    Ready,
    /// Service: the process died before being ready.
    Failed(Option<i32>),
    /// **Task**: it went all the way. `0` is a success — that's the whole point
    /// of the distinction, a task that finishes isn't a failure.
    Done(i32),
    /// Still alive, still silent, time's up.
    Timeout,
    /// Launched, but no port to probe: we don't pretend to know.
    Unverifiable,
}

/// How long we give a service with no declared port to announce one in its
/// output. Past that it won't have one: waiting the full timeout for that would
/// charge a minute to a service that is perfectly fine.
const PORT_GRACE: Duration = Duration::from_secs(3);

/// Waits for a verdict. **Never on the main thread** — this is a wait.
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

        // A task is judged only on its ending. Putting it through the port test
        // would make it report “died before being ready” for a successful build
        // — the very flaw we're fixing here.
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

/// A live process doesn't mean a ready server: a `vite` takes a second, a Rust
/// build several minutes. The only checkable truth is that the port accepts a
/// connection.
fn port_answers(port: u16) -> bool {
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(150)).is_ok()
}

struct Running {
    child: Child,
    started_at: i64,
    /// What this launch holds, and its name so we can say it.
    ///
    /// **Locks live here and nowhere else.** A separate registry falls out of
    /// sync the moment a process dies in a way we didn't foresee; carried by the
    /// entry, a lock is released exactly when the entry disappears — stop asked
    /// for, death observed, app closed. It can't leak.
    locks: Vec<String>,
    name: String,
}

/// Who holds what. `None` if the resource is free.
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

/// What a start gave. **A refusal isn't an error**: “it's already running” and
/// “the resource is taken” are states of the world, which the caller must be
/// able to show rather than treat as a failure.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum Start {
    Started,
    /// This particular thing is already running.
    AlreadyRunning,
    /// Another one holds a resource this one needs.
    Blocked {
        lock: String,
        by_id: String,
        by_name: String,
        /// Since when, so we can say “for two minutes”.
        since: i64,
    },
}

/// Observes deaths and releases what they were holding.
///
/// Called before any decision: a lock held by an already-dead process would
/// block everyone until the interface's next poll.
fn reap(
    sup: &Supervisor,
    running: &mut HashMap<String, Running>,
    exits: &mut HashMap<String, i32>,
) {
    let dead: Vec<(String, i32)> = running
        .iter_mut()
        .filter_map(|(k, r)| match r.child.try_wait() {
            Ok(Some(status)) => Some((k.clone(), status.code().unwrap_or(-1))),
            _ => None,
        })
        .collect();
    for (k, code) in dead {
        running.remove(&k);
        // **La mort est constatée ici et nulle part ailleurs**, donc c'est ici
        // qu'elle s'écrit. Sans cette ligne, une sortie qui s'arrête ne dit pas
        // si le programme a fini, s'il est tombé, ou si c'est nous qui avons
        // cessé de lire — et le code de sortie, qui répond exactement à ça,
        // n'était visible nulle part dans le journal.
        //
        // Ordre des verrous : `running`, `exits`, puis `logs`. Personne ne fait
        // l'inverse — `service_logs` et `note` ne prennent que `logs`.
        note(
            sup,
            &k,
            &if code == 0 {
                "terminé (code 0)".to_string()
            } else {
                format!("terminé, code {code}")
            },
        );
        exits.insert(k, code);
    }
}

#[derive(Default)]
pub struct Supervisor {
    running: Mutex<HashMap<String, Running>>,
    /// Last observed exit code, by key.
    exits: Mutex<HashMap<String, i32>>,
    /// Logs kept after the stop, so you can read what broke.
    logs: Mutex<HashMap<String, Arc<Mutex<Vec<String>>>>>,
    /// Port **observed** in the service's output, by key.
    ///
    /// Many tools write their port nowhere in the config: Next, Vite and friends
    /// announce it at startup. Rather than guess it — the analyser is forbidden
    /// from inventing — or make someone type it in, we read it where it's true.
    detected: Mutex<HashMap<String, Arc<Mutex<Option<u16>>>>>,
}

/// Spots `http://localhost:3000` or `http://127.0.0.1:5173` in a line.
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
    held(&store)
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))
}

fn file_path(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    Ok(project_root(store, project_id)?.join(DIR).join(FILE))
}

// -------------------------------------------------------------- definition

/// Internal read, callable from another module — the command is only a
/// facade over it.
pub fn read(store: &SharedStore, project_id: &str) -> Result<Vec<Service>, String> {
    let path = file_path(store, project_id)?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<ServiceFile>(&raw)
            .map(|f| f.services)
            .map_err(|e| format!("services.json is unreadable: {e}")),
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
    crate::fsx::write_atomic(&path, raw).map_err(|e| format!("cannot write: {e}"))
}

// ----------------------------------------------------------------- analysis

/// The analysis model.
/// Haiku was tried: too tight, it missed a whole subproject on a repository
/// with several roots. Exhaustiveness wins here, because a forgotten service is
/// invisible — the human can't promote what they aren't shown, whereas one
/// proposal too many costs a click.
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

/// Extracts the first JSON object from an answer, with or without a markdown
/// fence.
fn extract_json(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end > start {
        Some(&text[start..=end])
    } else {
        None
    }
}

/// Asks a throwaway agent what can be launched.
/// Changes nothing: the proposal comes back to the interface, the human
/// promotes (charter §1).
///
/// `async` + `spawn_blocking`: a **synchronous** Tauri command runs on the main
/// thread, so an analysis taking several minutes froze the whole window. The
/// blocking work goes off to a dedicated thread.
#[tauri::command]
pub async fn services_analyze(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Service>, String> {
    // The lock is released before any wait: nothing must be held during the
    // minutes of analysis.
    let cwd = {
        let root = project_root(&store, &project_id)?;
        root.to_string_lossy().to_string()
    };

    // Haiku is enough: this is extraction from configuration files, not
    // reasoning. And the proposal goes past the human before being kept anyway
    // (charter §1), so a mistake costs a click.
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
    .map_err(|e| format!("analysis interrupted: {e}"))??;

    let raw = extract_json(&answer)
        .ok_or_else(|| format!("unusable answer from the agent:\n{answer}"))?;

    serde_json::from_str::<ServiceFile>(raw)
        .map(|f| f.services)
        .map_err(|e| format!("proposition illisible ({e}) :\n{raw}"))
}

// ---------------------------------------------------------------- execution

/// **`async` is mandatory.** This command opens one TCP connection per service
/// to find out whether its port answers, waiting 150 ms each — and the
/// interface calls it **every 2.5 seconds**. Synchronous, that was a main
/// thread freeze twice a second on average.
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

/// Tout ce que le superviseur retient encore pour un projet : l'identifiant, et
/// son code de sortie s'il est mort.
///
/// `status_of` juste en dessous répond sur une liste **qu'on lui donne** — il
/// part des services déclarés. Ici on part de l'autre bout : ce qui tourne ou a
/// tourné, y compris ce qui n'est écrit dans aucun `services.json`. C'est la
/// seule façon de retrouver une exécution ad hoc, qui n'existe que parce qu'on
/// l'a lancée.
///
/// `None` veut dire vivant, `Some(code)` fini. On ne rend pas de nom : le
/// superviseur l'oublie avec le processus, et c'est à celui qui a lancé de s'en
/// souvenir.
pub fn known_of(sup: &Supervisor, project_id: &str) -> Vec<(String, Option<i32>)> {
    let mut running = held(&sup.running);
    let mut exits = held(&sup.exits);
    reap(sup, &mut running, &mut exits);

    let prefix = format!("{project_id}:");
    let mut out: Vec<(String, Option<i32>)> = running
        .keys()
        .filter_map(|k| k.strip_prefix(&prefix).map(|id| (id.to_string(), None)))
        .collect();
    out.extend(
        exits
            .iter()
            .filter_map(|(k, c)| k.strip_prefix(&prefix).map(|id| (id.to_string(), Some(*c)))),
    );
    out
}

pub fn status_of(
    sup: &Supervisor,
    project_id: &str,
    services: Vec<Service>,
) -> Vec<ServiceStatus> {
    /* **Deux temps, et le partage n'est pas cosmétique : c'est le piège du
       §10, payé deux fois déjà.**

       Sonder un port, c'est `port_answers` — 150 ms d'attente de connexion, une
       fois par service. Fait sous les verrous, comme ici auparavant, ça les
       retenait pour toute la durée du balayage : or l'écran interroge cet
       état toutes les 2,5 s et `wait_ready` y revient toutes les 200 ms pendant
       dix minutes. Démarrer, arrêter et lister attendaient donc derrière un
       port mort, sans que rien ne dise pourquoi.

       On lit d'abord ce que la mémoire sait — c'est instantané — on rend les
       verrous, et on ne sonde le réseau qu'ensuite. Le troisième verrou,
       `detected`, était en plus pris à l'intérieur des deux autres ; il rentre
       dans le premier temps avec eux. */
    struct Seen {
        id: String,
        up: bool,
        pid: Option<u32>,
        started_at: Option<i64>,
        last_exit: Option<i32>,
        detected: Option<u16>,
        effective: Option<u16>,
    }

    let seen: Vec<Seen> = {
        let mut running = held(&sup.running);
        let mut exits = held(&sup.exits);

        // A process can be dead without us asking: we observe it here rather
        // than keep a watchdog thread.
        reap(sup, &mut running, &mut exits);

        services
            .into_iter()
            .map(|service| {
                let id = service.id;
                let k = key(project_id, &id);

                let detected = held(&sup.detected).get(&k).and_then(|cell| *held(&cell));
                // **The observed port wins over the declared port**, and the
                // opposite was a flaw. The declared one is an intention, the
                // observed one is a fact: when Vite or Next falls back to 3001
                // because 3000 is taken, probing 3000 gets *someone else* to
                // answer — we announced “ready” and gave the neighbour's
                // address.
                let effective = detected.or(service.port);

                match running.get(&k) {
                    Some(r) => Seen {
                        id,
                        up: true,
                        pid: Some(r.child.id()),
                        started_at: Some(r.started_at),
                        last_exit: None,
                        detected,
                        effective,
                    },
                    None => Seen {
                        id,
                        up: false,
                        pid: None,
                        started_at: None,
                        last_exit: exits.get(&k).copied(),
                        detected: None,
                        effective: None,
                    },
                }
            })
            .collect()
    };

    seen.into_iter()
        .map(|s| ServiceStatus {
            id: s.id,
            running: s.up,
            pid: s.pid,
            started_at: s.started_at,
            last_exit: s.last_exit,
            // Hors verrou, et seulement pour ce qui tourne : un service arrêté
            // n'a pas de port à interroger, et ne répondait déjà pas ici.
            ready: if s.up { s.effective.map(port_answers) } else { None },
            detected_port: s.detected,
        })
        .collect()
}

/// Are the dependencies missing? If so, returns the install service to run — a
/// service like any other, so supervised, logged, stoppable.
///
/// Preparing the environment is the **workshop's** job, not the agent's: it is
/// mechanical, deterministic, and has no business in a conversation. But it
/// touches the network and the disk, so we never trigger it on our own.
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

    // The package manager is derived from the lock file, not from a preference:
    // it's the one the project was built with.
    let command = if cwd.join("pnpm-lock.yaml").is_file() {
        "pnpm install"
    } else if cwd.join("yarn.lock").is_file() {
        "yarn install"
    } else if cwd.join("bun.lockb").is_file() || cwd.join("bun.lock").is_file() {
        "bun install"
    } else {
        "npm install"
    };

    // **The install belongs to the folder, not to the service.** Three services
    // in `app/` share a single `node_modules`: naming them after their caller
    // made three, so three concurrent installs — and §10 says they corrupt one
    // another. One identity per folder, and the lock for what identity doesn't
    // cover.
    let dir = service.dir.trim().trim_matches(['/', '\\']).to_string();
    let slug: String = if dir.is_empty() {
        "root".into()
    } else {
        dir.chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect()
    };

    Ok(Some(Service {
        id: format!("install--{slug}"),
        name: format!("Dependencies · {}", if dir.is_empty() { "root" } else { &dir }),
        command: command.to_string(),
        port: None,
        description: String::new(),
        kind: Kind::Build,
        locks: vec![format!("node_modules:{slug}")],
        dir,
    }))
}

/// **`async` is mandatory.** Starting a service creates a process and prepares
/// its log files.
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
    .map_err(|e| format!("launch interrupted: {e}"))?
}

pub fn start_of(
    app: &AppHandle,
    store: &SharedStore,
    sup: &Supervisor,
    project_id: &str,
    service: Service,
) -> Result<Start, String> {
    let k = key(&project_id, &service.id);

    /// What forbids starting, if anything does. Under a lock held by the
    /// caller: observing and reserving must be indivisible.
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

    // First examination, before launching anything: in the common case it avoids
    // a process created for nothing. It isn't enough — see below.
    {
        let mut running = held(&sup.running);
        let mut exits = held(&sup.exits);
        reap(sup, &mut running, &mut exits);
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
        return Err(format!("folder not found: {}", cwd.display()));
    }

    let mut cmd = shell_command(&service.command);
    cmd.current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // On demande poliment de ne pas colorer. La plupart des outils
        // s'abstiennent déjà quand leur sortie n'est pas un terminal ; ceux qui
        // colorent quand même respectent souvent cette convention. Ce n'est
        // qu'une demande — `strip_ansi` est la garantie.
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0");

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot launch: {e}"))?;
    crate::jobs::adopt(&child);

    // The pipes are detached **before** the reservation: the child then goes
    // into the map, and nothing can be taken from it any more. The kernel
    // buffers what it writes in the meantime, so nothing is lost.
    let out = child.stdout.take();
    let err = child.stderr.take();

    // Second examination, and it's the one that counts: observing and recording
    // happen under the **same** lock, so nothing can slip between “the resource
    // is free” and “I'm holding it”. Without that, two simultaneous starts both
    // went through.
    //
    // The price is a process started then killed, in the rare case where we lose
    // the race. It's harmless: we kill it before it has done anything, and cargo
    // and pnpm take their own lock anyway.
    // When we lose, the child is **handed back** to us rather than left in the
    // map: going to fetch it by its key would kill the one already holding the
    // place, not ours.
    let lost: Option<(Start, Child)> = {
        let mut running = held(&sup.running);
        let mut exits = held(&sup.exits);
        reap(sup, &mut running, &mut exits);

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

    // Outside the lock: `kill_tree` waits for `taskkill`, and §10 forbids
    // holding a shared lock during a long operation.
    if let Some((state, mut child)) = lost {
        kill_tree(&mut child);
        return Ok(state);
    }

    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let file = prepare_log_file(&root_for_logs, &service.id);
    let detected: Arc<Mutex<Option<u16>>> = Arc::new(Mutex::new(None));

    // Logs are a source of evidence (charter §3): in memory for immediate
    // display, on disk for everything else.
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

    held(&sup.detected).insert(k.clone(), detected);
    held(&sup.logs).insert(k, logs);

    let _ = app.emit("service://changed", &project_id);
    Ok(Start::Started)
}

/// **`async` is mandatory.** Stopping goes through `taskkill /T`, so a
/// subprocess we wait on.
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

/// Écrit une ligne **à nous** dans la sortie d'un service.
///
/// Le journal ne contient que ce que le programme a dit. Quand on l'arrête, il
/// ne dit rien — il meurt au milieu d'une phrase — et la sortie s'arrête sans
/// qu'on sache si c'est la fin, une panne, ou l'affichage qui a lâché. Trois
/// jours plus tard on relit ça et il n'y a aucune différence entre « arrêté » et
/// « planté ».
///
/// Le tiret cadratin en tête pour qu'on voie tout de suite que la ligne ne vient
/// pas du programme : ce n'est pas sa voix, c'est celle de l'atelier.
fn note(sup: &Supervisor, k: &str, text: &str) {
    if let Some(l) = held(&sup.logs).get(k) {
        let mut guard = held(&l);
        if guard.len() >= LOG_CAP {
            guard.remove(0);
        }
        guard.push(format!("— {text}"));
    }
}

pub fn stop_of(
    app: &AppHandle,
    sup: &Supervisor,
    project_id: &str,
    service_id: &str,
) -> Result<(), String> {
    let k = key(&project_id, &service_id);
    // La note **avant** de tuer : le fil de lecture pousse encore des lignes, et
    // l'écrire après la ferait apparaître au milieu des dernières, comme si le
    // programme avait continué à parler après l'arrêt.
    if held(&sup.running).contains_key(&k) {
        note(sup, &k, "arrêté depuis l'atelier");
    }
    // **Le retrait est lié avant le `if let`, et c'est tout l'objet de la
    // ligne.** Dans un `if let`, le verrou temporaire du sujet vit jusqu'à
    // l'accolade fermante : `kill_tree` — `taskkill /T /F` puis `child.wait()`
    // — tournait donc avec le superviseur de toutes les conversations bloqué.
    // Lié ici, le verrou tombe à la fin de cette instruction-ci. La forme juste
    // était déjà employée plus haut, sur l'enfant qui perd la course ; celle-ci
    // avait été manquée.
    let gone = held(&sup.running).remove(&k);
    if let Some(mut r) = gone {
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
    held(&sup.logs)
        .get(&k)
        .map(|l| held(&l).clone())
        .unwrap_or_default()
}

/// Cut everything — called when the application closes.
/// No service outlives the app (invariant 6).
pub fn shutdown(sup: &Supervisor) {
    let mut running = held(&sup.running);
    for (_, mut r) in running.drain() {
        kill_tree(&mut r.child);
    }
}

// -------------------------------------------------------------------- internal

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

/// Ce qu'un terminal aurait interprété, retiré du texte.
///
/// NestJS — et beaucoup d'autres — colorent leurs logs avec des séquences
/// d'échappement : `ESC[32m`, `ESC[38;5;3m`, `ESC[39m`. Un terminal les
/// consomme et change de couleur ; nous, on écrivait l'octet `ESC` tel quel,
/// qui se dessine en carré. Une ligne de log devenait illisible pour trois
/// caractères de couleur qu'on n'affiche même pas.
///
/// **Nettoyé à la capture, pas à l'affichage.** Le fichier est décrit plus bas
/// comme « le vrai support : un agent le lit et le filtre avec ses propres
/// outils » — un agent qui `grep` un fichier truffé d'échappements travaille
/// sur du bruit et le paie en contexte. Et le panneau, le fichier, et un `cat`
/// à la main y gagnent d'un coup au lieu de trois.
///
/// On perd la couleur. Elle n'était pas affichée : l'interpréter demanderait un
/// vrai lecteur de séquences dans le panneau, et ce n'est pas ce qui manque
/// pour lire un log.
fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line.chars().peekable();

    while let Some(c) = rest.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match rest.next() {
            // CSI : des paramètres, puis un octet final entre `@` et `~`.
            // C'est la forme des couleurs, mais aussi des déplacements de
            // curseur et des effacements — tout part pareil.
            Some('[') => {
                for c in rest.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&c) {
                        break;
                    }
                }
            }
            // OSC : titre de fenêtre, lien cliquable. Se termine par BEL ou par
            // `ESC \`.
            Some(']') => {
                while let Some(c) = rest.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' {
                        rest.next();
                        break;
                    }
                }
            }
            // Séquence à deux caractères, ou un `ESC` seul en fin de ligne :
            // le second caractère est déjà consommé, il n'y a rien à garder.
            _ => {}
        }
    }
    out
}

/// Ce qu'une ligne de progression laisse voir.
///
/// Une barre d'avancement réécrit la même ligne avec des retours chariot. Sans
/// nouvelle ligne, `lines()` rend les cent états successifs collés bout à bout.
/// Un terminal n'en montre qu'un : le dernier.
fn last_redraw(line: &str) -> &str {
    line.rsplit('\r').next().unwrap_or(line)
}

/// Le texte qu'un programme a vraiment écrit.
///
/// **L'UTF-8 d'abord**, et sans condition : tout ce qui a été écrit ce siècle —
/// cargo, node, pnpm, git — l'écrit en UTF-8, et il se reconnaît sans ambiguïté.
/// Un texte valide en UTF-8 n'est presque jamais du hasard.
///
/// **Sinon la page de codes OEM.** C'est celle des outils natifs de Windows, et
/// on la demande au système au lieu de la deviner : elle vaut 850 sur une
/// machine française, 437 sur une américaine, et se tromper de table produit
/// des accents faux — ce qu'on essaie précisément d'éviter.
///
/// On n'a jamais eu le choix entre « juste » et « approximatif » ici : on
/// l'avait entre deux approximations. Décoder de travers donnait `Dur�e`,
/// refuser de décoder coupait le journal au premier accent. La troisième
/// option, c'est de demander.
#[cfg(windows)]
fn decode(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    use windows::Win32::Globalization::{GetOEMCP, MultiByteToWideChar, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};
    unsafe {
        let cp = GetOEMCP();
        let flags = MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0);
        let n = MultiByteToWideChar(cp, flags, bytes, None);
        if n <= 0 {
            return String::from_utf8_lossy(bytes).into_owned();
        }
        let mut wide = vec![0u16; n as usize];
        let m = MultiByteToWideChar(cp, flags, bytes, Some(&mut wide));
        if m <= 0 {
            return String::from_utf8_lossy(bytes).into_owned();
        }
        String::from_utf16_lossy(&wide[..m as usize])
    }
}

/// Ailleurs, tout est en UTF-8 depuis longtemps : le remplacement suffit, et il
/// ne se déclenchera pas.
#[cfg(not(windows))]
fn decode(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// Une ligne, **quel que soit ce que le programme a écrit dedans**.
///
/// `BufRead::lines()` exige de l'UTF-8 et rend une erreur sinon. Avec
/// `map_while(Result::ok)`, cette erreur ne se lisait pas comme « cette
/// ligne-là est illisible » mais comme « le flux est fini » : la lecture
/// s'arrêtait net.
///
/// Sur un Windows français c'est la règle et non l'exception — les outils
/// natifs écrivent dans la page de codes OEM. Le journal s'arrêtait **au
/// premier accent**, et le thread mourait aussitôt après en émettant
/// `service://ended` : l'atelier annonçait « terminé » sur une commande qui
/// continuait de tourner, sortie vide à l'appui. C'est exactement ce qu'on
/// cherchait à ne plus jamais faire.
///
/// On lit donc des octets jusqu'au saut de ligne, et `decode` les interprète.
fn read_line_lossy(reader: &mut impl BufRead) -> Option<String> {
    let mut buf = Vec::new();
    match reader.read_until(b'\n', &mut buf) {
        Ok(0) | Err(_) => None,
        Ok(_) => {
            while matches!(buf.last(), Some(b'\n' | b'\r')) {
                buf.pop();
            }
            Some(decode(&buf))
        }
    }
}

fn pipe_into(
    mut reader: impl BufRead + Send + 'static,
    logs: Arc<Mutex<Vec<String>>>,
    file: Option<Arc<Mutex<std::fs::File>>>,
    detected: Arc<Mutex<Option<u16>>>,
    app: AppHandle,
    k: String,
) {
    std::thread::spawn(move || {
        while let Some(raw) = read_line_lossy(&mut reader) {
            // **Deux lecteurs, deux besoins, et le code les séparait déjà.**
            //
            // L'écran garde les couleurs : `service_logs` sert depuis la
            // mémoire, et le panneau sait les rendre (`lib/ansi.ts`). Le
            // fichier les perd : il est décrit plus bas comme « le vrai
            // support : un agent le lit et le filtre avec ses propres outils »,
            // et un agent qui `grep` des échappements travaille sur du bruit.
            //
            // Les retours chariot d'une barre de progression partent des deux
            // côtés : ce n'est pas de la couleur, c'est une ligne réécrite, et
            // aucun des deux lecteurs ne veut ses cent états successifs.
            let shown = last_redraw(&raw).to_string();
            let line = strip_ansi(&shown);

            // Le reniflage travaille sur le texte nettoyé : un numéro entouré
            // de codes de couleur ne ressemble plus à un numéro, et le motif ne
            // le trouvait pas. Un service coloré ne rapportait jamais son port.
            if held(&detected).is_none() {
                if let Some(port) = sniff_port(&line) {
                    *held(&detected) = Some(port);
                    log::info!("[service {k}] port seen: {port}");
                }
            }
            {
                let mut guard = held(&logs);
                if guard.len() >= LOG_CAP {
                    guard.remove(0);
                }
                guard.push(shown.clone());
            }
            // The file is the real support: an agent reads it and filters it
            // with its own tools, and it survives the app being stopped.
            if let Some(f) = &file {
                use std::io::Write;
                let mut f = held(&f);
                let _ = writeln!(f, "{line}");
            }
        }
        let _ = app.emit("service://ended", &k);
    });
}

/// `<project>/.better-vibes/logs/<service>.log`
///
/// Inside the project so the agent reaches it by a natural relative path, but
/// **outside git**: this is execution output, not work state.
fn prepare_log_file(root: &Path, service_id: &str) -> Option<Arc<Mutex<std::fs::File>>> {
    let dir = root.join(DIR).join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    crate::projects::ensure_ignore(root);

    let path = dir.join(format!("{service_id}.log"));
    // A launch overwrites the previous one, but we keep the run before that:
    // it's often the one that crashed you want to re-read.
    if path.exists() {
        let _ = std::fs::rename(&path, dir.join(format!("{service_id}.prev.log")));
    }

    std::fs::File::create(&path).ok().map(|f| Arc::new(Mutex::new(f)))
}

/// Killing the parent isn't enough: a `pnpm dev` starts vite, which starts node.
/// Without the whole tree you accumulate ghost servers squatting ports — we've
/// lived it three times while building this app.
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
