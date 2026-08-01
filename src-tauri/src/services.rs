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
    service
        .port
        .or(detected)
        .map(|p| format!("http://localhost:{p}"))
}

/// Ce qu'un démarrage a **vraiment** donné.
///
/// Un `service_start` qui rend la main tout de suite oblige l'appelant à
/// sonder en boucle, chaque sondage étant un aller-retour complet. Pire : les
/// trois issues — prêt, mort au boot, trop lent — sont indiscernables sans
/// verdict, donc un échec ressemble à de la lenteur jusqu'au bout du délai.
pub enum Ready {
    /// Le port répond.
    Ready,
    /// Le processus est mort avant d'être prêt.
    Failed(Option<i32>),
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

const ANALYZE_PROMPT: &str = r#"Analyse ce projet et identifie TOUS les services lançables en développement : serveurs, applications, sites, workers.

Méthode, dans cet ordre :
1. liste RÉCURSIVEMENT les fichiers de configuration du dépôt — `package.json`, `Cargo.toml`, `Makefile`, `docker-compose*`, `*.csproj`, `pyproject.toml` — sans t'arrêter à la racine, et en ignorant `node_modules`, `target`, `dist`, `build`, `.git` ;
2. un dépôt contient souvent PLUSIEURS sous-projets côte à côte (un site, une application, une API) : traite chacun séparément ;
3. pour chacun, ouvre le fichier et lis les scripts réellement définis.

Règles :
- appuie-toi UNIQUEMENT sur des fichiers réels ;
- n'invente aucune commande : si tu n'es pas certain, n'inclus pas le service ;
- mais n'omets pas un sous-projet parce qu'il est imbriqué : un oubli est invisible pour l'utilisateur ;
- `dir` est le chemin RELATIF à la racine du projet depuis lequel la commande doit être lancée (chaîne vide pour la racine) ;
- `port` uniquement si tu le lis quelque part, sinon null ;
- `id` en kebab-case, court et stable.

Réponds UNIQUEMENT avec un bloc ```json, sans aucun texte avant ni après :

```json
{"services":[{"id":"website","name":"Site vitrine","dir":"website","command":"pnpm dev","port":3000,"description":"une phrase"}]}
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

    services
        .into_iter()
        .map(|service| {
            let id = service.id;
            let k = key(project_id, &id);

            // Un processus peut être mort sans qu'on l'ait demandé : on le
            // constate ici plutôt que de maintenir un fil de surveillance.
            let mut finished: Option<i32> = None;
            if let Some(r) = running.get_mut(&k) {
                if let Ok(Some(status)) = r.child.try_wait() {
                    finished = Some(status.code().unwrap_or(-1));
                }
            }
            if let Some(code) = finished {
                running.remove(&k);
                exits.insert(k.clone(), code);
            }

            let detected = sup
                .detected
                .lock()
                .unwrap()
                .get(&k)
                .and_then(|cell| *cell.lock().unwrap());
            // Le port déclaré prime : c'est une intention. Le port observé sert
            // quand il n'y en a pas.
            let effective = service.port.or(detected);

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

    Ok(Some(Service {
        id: format!("{}--install", service.id),
        name: format!("Dependencies · {}", service.name),
        dir: service.dir,
        command: command.to_string(),
        port: None,
        description: String::new(),
    }))
}

/// **`async` obligatoire.** Lancer un service crée un processus et prépare ses
/// fichiers de log.
#[tauri::command]
pub async fn service_start(
    app: AppHandle,
    project_id: String,
    service: Service,
) -> Result<(), String> {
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
) -> Result<(), String> {
    let k = key(&project_id, &service.id);

    {
        let mut running = sup.running.lock().unwrap();
        if let Some(r) = running.get_mut(&k) {
            if matches!(r.child.try_wait(), Ok(None)) {
                return Err(format!("“{}” is already running", service.name));
            }
            running.remove(&k);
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

    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let file = prepare_log_file(&root_for_logs, &service.id);
    let detected: Arc<Mutex<Option<u16>>> = Arc::new(Mutex::new(None));

    // Les logs sont une source de preuve (charte §3) : en mémoire pour
    // l'affichage immédiat, sur disque pour tout le reste.
    if let Some(out) = child.stdout.take() {
        pipe_into(
            BufReader::new(out),
            logs.clone(),
            file.clone(),
            detected.clone(),
            app.clone(),
            k.clone(),
        );
    }
    if let Some(err) = child.stderr.take() {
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

    sup.logs.lock().unwrap().insert(k.clone(), logs);
    sup.exits.lock().unwrap().remove(&k);
    sup.running.lock().unwrap().insert(
        k,
        Running {
            child,
            started_at: now_ms(),
        },
    );

    let _ = app.emit("service://changed", &project_id);
    Ok(())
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

    // On ne versionne jamais des logs.
    let ignore = root.join(DIR).join(".gitignore");
    if !ignore.exists() {
        let _ = std::fs::write(&ignore, "logs/\n");
    }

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
