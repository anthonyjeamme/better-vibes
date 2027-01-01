//! Ce que le moteur de process demande au disque et à git.
//!
//! **La machine à états n'est pas ici** : elle est dans `src/lib/process.ts`
//! (pure, essayée par `scripts/try-process.ts`) et `src/store/process.ts` la
//! fait tourner, dans l'atelier — comme les tâches, dont l'agent se pilote déjà
//! de là. Ce module ne sait ni ce qu'est une étape ni ce qu'est une porte ; il
//! lit, écrit, compte des fichiers, crée un worktree et trouve un port.
//!
//! Tous les chemins sont relatifs à la racine du projet, et n'en sortent pas :
//! ils viennent d'un fichier YAML, donc de n'importe qui.

use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::held::held;
use crate::projects::{root_of, SharedStore};

/// `root/rel`, si `rel` reste dedans. Sur le texte et pas sur le disque : la
/// cible n'existe pas forcément encore.
fn inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = Path::new(rel.trim());
    let mut out = root.to_path_buf();
    for c in rel.components() {
        match c {
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => return Err(format!("chemin hors du projet : {}", rel.display())),
        }
    }
    Ok(out)
}

/// Comme `inside`, et le chemin réel reste aussi dans le projet : un lien posé
/// dans le dépôt ne fait pas lire ailleurs.
fn existing(root: &Path, rel: &str) -> Result<Option<PathBuf>, String> {
    let path = inside(root, rel)?;
    let Ok(real) = path.canonicalize() else { return Ok(None) };
    let real_root = root.canonicalize().map_err(|e| e.to_string())?;
    if !real.starts_with(&real_root) {
        return Err(format!("chemin hors du projet : {rel}"));
    }
    Ok(Some(path))
}

/// Un nom de tâche devient un dossier **et une branche** : rien d'autre que des
/// lettres, des chiffres et des tirets.
pub(crate) fn plain(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Le texte d'un fichier, `null` s'il n'existe pas.
#[tauri::command(async)]
pub fn process_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
) -> Result<Option<String>, String> {
    let root = root_of(&store, &project_id)?;
    match existing(&root, &path)? {
        Some(p) if p.is_file() => {
            crate::fsx::read_text(&p).map_err(|e| format!("{path} : {e}"))
        }
        _ => Ok(None),
    }
}

/// Écrit d'un bloc, en créant les dossiers.
#[tauri::command(async)]
pub fn process_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
    text: String,
) -> Result<(), String> {
    let target = inside(&root_of(&store, &project_id)?, &path)?;
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{path} : {e}"))?;
    }
    crate::fsx::write_atomic(&target, text).map_err(|e| format!("{path} : {e}"))
}

/// Les sous-dossiers directs, par ordre alphabétique. Absent = aucun.
#[tauri::command(async)]
pub fn process_dirs(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
) -> Result<Vec<String>, String> {
    let root = root_of(&store, &project_id)?;
    let Some(dir) = existing(&root, &path)? else { return Ok(vec![]) };
    let mut out: Vec<String> = std::fs::read_dir(dir)
        .map_err(|e| format!("{path} : {e}"))?
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    out.sort();
    Ok(out)
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// Relatif à la racine du projet, en `/`.
    pub path: String,
    /// La date d'écriture : une image réécrite sous le même nom n'est plus la même.
    pub stamp: u64,
}

/// Au-delà, ce n'est plus une production qu'on montre.
const MAX_FILES: usize = 200;

/// Les fichiers que désigne chaque motif : un fichier, un dossier (tout ce
/// qu'il contient), ou un nom avec des `*`.
#[tauri::command(async)]
pub fn process_files(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    patterns: Vec<String>,
) -> Result<Vec<Vec<Found>>, String> {
    let root = root_of(&store, &project_id)?;
    patterns.iter().map(|p| matching(&root, p)).collect()
}

fn matching(root: &Path, pattern: &str) -> Result<Vec<Found>, String> {
    let mut out = Vec::new();
    let (dir, name) = pattern.rsplit_once('/').unwrap_or(("", pattern));
    if name.contains('*') {
        if let Some(d) = existing(root, dir)? {
            for e in std::fs::read_dir(d).into_iter().flatten().flatten() {
                if e.path().is_file() && fits(name, &e.file_name().to_string_lossy()) {
                    out.push(e.path());
                }
            }
        }
    } else if let Some(p) = existing(root, pattern)? {
        collect(&p, &mut out, 0);
    }
    out.sort_by_key(|p| natural(&p.to_string_lossy()));
    out.truncate(MAX_FILES);
    Ok(out
        .into_iter()
        .map(|p| Found {
            stamp: p
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis() as u64),
            path: p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/"),
        })
        .collect())
}

fn collect(path: &Path, out: &mut Vec<PathBuf>, depth: usize) {
    if path.is_file() {
        out.push(path.to_path_buf());
        return;
    }
    if depth > 4 || out.len() >= MAX_FILES {
        return;
    }
    for e in std::fs::read_dir(path).into_iter().flatten().flatten() {
        // Sans suivre les liens : une boucle ne se referme jamais.
        if e.file_type().is_ok_and(|t| !t.is_symlink()) && e.file_name() != "node_modules" {
            collect(&e.path(), out, depth + 1);
        }
    }
}

/// `concept-*.png` contre `concept-3.png`.
fn fits(pattern: &str, name: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == name,
        Some((head, tail)) => name.strip_prefix(head).is_some_and(|rest| {
            rest.char_indices()
                .map(|(i, _)| i)
                .chain([rest.len()])
                .any(|i| fits(tail, &rest[i..]))
        }),
    }
}

/// `concept-2` avant `concept-10`.
fn natural(s: &str) -> Vec<(String, u64)> {
    let mut out = Vec::new();
    let (mut text, mut digits) = (String::new(), String::new());
    for c in s.chars() {
        if c.is_ascii_digit() {
            digits.push(c);
        } else {
            if !digits.is_empty() {
                out.push((std::mem::take(&mut text), digits.parse().unwrap_or(u64::MAX)));
                digits.clear();
            }
            text.push(c);
        }
    }
    out.push((text, digits.parse().unwrap_or(0)));
    out
}

/// Réserve un nom de tâche en créant son dossier, et rend celui qu'on a eu :
/// `bandit`, sinon `bandit-2`…
///
/// Pris aussi quand un worktree ou une branche porte déjà ce nom : l'étape qui
/// voudra le sien, plus tard, tomberait sur le travail d'un autre.
#[tauri::command(async)]
pub fn process_claim(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    runs: String,
    repo: String,
    worktrees: String,
    name: String,
) -> Result<String, String> {
    claim(&root_of(&store, &project_id)?, &runs, &repo, &worktrees, &name)
}

fn claim(root: &Path, runs: &str, repo: &str, worktrees: &str, name: &str) -> Result<String, String> {
    if !plain(name) {
        return Err(format!("nom de tâche invalide : {name}"));
    }
    let runs = inside(root, runs)?;
    let repo = inside(root, repo)?;
    let worktrees = inside(root, worktrees)?;
    std::fs::create_dir_all(&runs).map_err(|e| format!("{} : {e}", runs.display()))?;
    for n in 1..1000 {
        let candidate = if n == 1 { name.to_string() } else { format!("{name}-{n}") };
        if worktrees.join(&candidate).exists() || has_branch(&repo, &candidate) {
            continue;
        }
        // `create_dir` et non `_all` : il échoue si le dossier existe, et c'est
        // ce qui empêche deux lancements d'avoir le même.
        match std::fs::create_dir(runs.join(&candidate)) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{} : {e}", runs.display())),
        }
    }
    Err("aucun nom de tâche libre".into())
}

fn has_branch(repo: &Path, branch: &str) -> bool {
    let full = format!("refs/heads/{branch}");
    crate::git::git(repo, &["show-ref", "--verify", "--quiet", &full]).is_ok()
}

/// Le worktree d'une étape. Rend `true` s'il vient d'être créé, `false` s'il
/// était déjà là — une seconde tentative reprend le même.
#[tauri::command(async)]
pub fn process_worktree(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    folder: String,
    branch: String,
    from: String,
) -> Result<bool, String> {
    worktree(&root_of(&store, &project_id)?, &repo, &folder, &branch, &from)
}

pub(crate) fn worktree(root: &Path, repo: &str, folder: &str, branch: &str, from: &str) -> Result<bool, String> {
    let repo = inside(root, repo)?;
    let target = inside(root, folder)?;
    if branch.starts_with('-') || from.starts_with('-') {
        return Err("nom de branche invalide".into());
    }
    if target.join(".git").exists() {
        let on = crate::git::git(&target, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        return if on.trim() == branch {
            Ok(false)
        } else {
            Err(format!("{folder} est déjà un worktree, sur la branche {}", on.trim()))
        };
    }
    if target.read_dir().is_ok_and(|mut d| d.next().is_some()) {
        return Err(format!("{folder} existe déjà et n'est pas un worktree"));
    }
    // Un worktree effacé à la main reste inscrit chez git, qui refuserait.
    let _ = crate::git::git(&repo, &["worktree", "prune"]);
    let path = target.to_string_lossy().to_string();
    if has_branch(&repo, branch) {
        crate::git::git(&repo, &["worktree", "add", &path, branch])?;
    } else {
        crate::git::git(&repo, &["worktree", "add", "-b", branch, &path, from])?;
    }
    Ok(true)
}

/// Le premier port libre de la plage, hors de ceux qu'on nous interdit.
#[tauri::command(async)]
pub fn process_port(from: u16, to: u16, avoid: Vec<u16>) -> Result<u16, String> {
    (from..=to)
        .find(|p| !avoid.contains(p) && port_free(*p))
        .ok_or_else(|| format!("aucun port libre entre {from} et {to}"))
}

/// Personne ne répond, **et** on peut le prendre : sous Windows l'un ne dit pas
/// l'autre, selon l'adresse sur laquelle le voisin écoute.
fn port_free(port: u16) -> bool {
    let answers = |addr: SocketAddr| {
        TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok()
    };
    if answers((Ipv4Addr::LOCALHOST, port).into()) || answers((Ipv6Addr::LOCALHOST, port).into()) {
        return false;
    }
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok()
        && TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).is_ok()
}

// ─── Une tâche, plusieurs fenêtres ──────────────────────────────────────────

/// Au-delà, la fenêtre qui tenait la tâche est morte. Large : les minuteries
/// d'une fenêtre cachée peuvent ne battre qu'une fois par minute.
const LEASE: Duration = Duration::from_secs(150);

type Leases = HashMap<String, (String, Instant)>;

fn leases() -> &'static Mutex<Leases> {
    static L: OnceLock<Mutex<Leases>> = OnceLock::new();
    L.get_or_init(Default::default)
}

fn lease(all: &mut Leases, key: String, holder: String, now: Instant) -> bool {
    match all.get(&key) {
        Some((h, until)) if *h != holder && *until > now => false,
        _ => {
            all.insert(key, (holder, now + LEASE));
            true
        }
    }
}

/// Prend, ou renouvelle, le droit de faire avancer une tâche. `false` : une
/// autre fenêtre est dessus.
#[tauri::command]
pub fn process_lease(key: String, holder: String) -> bool {
    lease(&mut held(leases()), key, holder, Instant::now())
}

#[tauri::command]
pub fn process_release(key: String, holder: String) {
    let mut all = held(leases());
    if all.get(&key).is_some_and(|(h, _)| *h == holder) {
        all.remove(&key);
    }
}

// ─── Les outils ─────────────────────────────────────────────────────────────

/// Les demandes que personne n'a encore prises.
fn offered() -> &'static Mutex<HashSet<u64>> {
    static O: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
    O.get_or_init(Default::default)
}

/// Le temps qu'une fenêtre qui démarre réponde à l'appel.
const TAKE_WAIT: Duration = Duration::from_secs(12);
/// Prise, une demande lit des fichiers et en envoie parfois : c'est court.
const DONE_WAIT: Duration = Duration::from_secs(60);

/// **Passer un geste au moteur de process** : lister, lancer, lire, répondre.
///
/// Le moteur vit dans une page (`src/store/process.ts`), celle du service ou
/// celle du projet : on tend la demande jusqu'à ce que l'une la prenne. Le même
/// chemin pour l'agent d'une conversation (`mcp.rs`) et pour l'assistant vocal
/// (`bridge.ts`). Ce que le geste fait est dans `src/store/processTools.ts`.
pub fn act(app: &AppHandle, project_id: &str, body: Value) -> Result<Value, String> {
    let (id, rx) = crate::mcp::expect_reply(app);
    held(offered()).insert(id);
    let started = Instant::now();
    let answer = loop {
        // Redit tant que personne ne l'a prise : une page qui se charge n'écoute
        // pas encore.
        if held(offered()).contains(&id) {
            let _ = app.emit(
                "process://act",
                json!({ "actId": id, "projectId": project_id, "body": body }),
            );
        }
        if let Ok(reply) = rx.recv_timeout(Duration::from_secs(2)) {
            break Some(reply);
        }
        // La retirer de l'offre, c'est aussi empêcher qu'elle soit prise après
        // qu'on a dit que non.
        if started.elapsed() > TAKE_WAIT && held(offered()).remove(&id) {
            crate::mcp::forget_reply(app, id);
            return Err("Better Vibes n'a pas pris la demande : rien n'est fait. Il est peut-être en train de démarrer, réessaie dans un instant.".into());
        }
        if started.elapsed() > TAKE_WAIT + DONE_WAIT {
            break None;
        }
    };
    let Some(reply) = answer else {
        crate::mcp::forget_reply(app, id);
        return Err("Better Vibes a pris la demande et n'a pas répondu à temps : relis l'état avant de recommencer.".into());
    };
    let v: Value = serde_json::from_str(&reply).unwrap_or(Value::Null);
    if v.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        Ok(v)
    } else {
        Err(v.get("text").and_then(Value::as_str).unwrap_or("échec").to_string())
    }
}

/// `act`, pour le pont.
#[tauri::command]
pub async fn process_act(app: AppHandle, project_id: String, body: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || act(&app, &project_id, body))
        .await
        .map_err(|e| e.to_string())?
}

/// Une seule fenêtre exécute : la première qui la prend.
#[tauri::command]
pub fn process_take(id: u64) -> bool {
    held(offered()).remove(&id)
}

/// Cette conversation est-elle le tour d'un chef de chantier ? Jumeau de
/// `isChief` (`src/lib/chantier.ts`) : `h`, l'heure en base 36, quatre signes.
pub fn is_chief(conversation: &str) -> bool {
    conversation.strip_prefix('h').is_some_and(|rest| {
        (9..=12).contains(&rest.len())
            && rest.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
    })
}

/// Le projet peut-il avoir des process ? Sinon ses agents n'en entendent pas
/// parler. On ne lit pas le YAML ici : c'est `lib/process.ts` qui le comprend.
pub fn enabled(root: &Path) -> bool {
    root.join(".better-vibes/workspace.yaml").is_file() || root.join("main/.better-vibes").is_dir()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::git;

    #[test]
    fn une_tache_n_a_qu_un_meneur_et_un_mort_la_rend() {
        let mut all = Leases::new();
        let now = Instant::now();
        let mut take = |who: &str, at: Instant| lease(&mut all, "p/t".into(), who.into(), at);
        assert!(take("a", now));
        assert!(take("a", now), "il renouvelle");
        assert!(!take("b", now));
        assert!(take("b", now + LEASE + Duration::from_secs(1)));
        assert!(!take("a", now + LEASE + Duration::from_secs(2)));
    }

    #[test]
    fn une_demande_ne_se_prend_qu_une_fois() {
        held(offered()).insert(u64::MAX);
        assert!(process_take(u64::MAX));
        assert!(!process_take(u64::MAX));
    }

    #[test]
    fn un_chef_se_reconnait_a_son_identifiant() {
        assert!(is_chief("hmjq2x8k1ab12"));
        assert!(!is_chief("cmjq2x8k1ab12"), "une conversation ordinaire");
        assert!(!is_chief("pmjq2x8k1ab12"), "une étape de process");
        assert!(!is_chief("h"));
        assert!(!is_chief("hello-world"));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bv-process-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn project(name: &str) -> PathBuf {
        let root = scratch(name);
        let main = root.join("main");
        std::fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-b", "main"]).unwrap();
        std::fs::write(main.join("a.txt"), "a").unwrap();
        git(&main, &["add", "."]).unwrap();
        git(&main, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "a"]).unwrap();
        root
    }

    #[test]
    fn un_chemin_ne_sort_pas_du_projet() {
        let root = Path::new("racine");
        assert!(inside(root, "../x").is_err());
        assert!(inside(root, "a/../../x").is_err());
        assert!(inside(root, "/etc/x").is_err());
        assert_eq!(inside(root, "./a/b").unwrap(), root.join("a").join("b"));
    }

    #[test]
    fn un_motif_trouve_ses_fichiers_dans_l_ordre() {
        let root = scratch("motif");
        let dir = root.join("run");
        std::fs::create_dir_all(dir.join("sous")).unwrap();
        for f in ["concept-10.png", "concept-2.png", "concepts.md", "sous/x.md"] {
            std::fs::write(dir.join(f), "x").unwrap();
        }
        let names = |p: &str| -> Vec<String> {
            matching(&root, p).unwrap().into_iter().map(|f| f.path).collect()
        };
        assert_eq!(names("run/concept-*.png"), ["run/concept-2.png", "run/concept-10.png"]);
        assert_eq!(names("run/concepts.md"), ["run/concepts.md"]);
        assert_eq!(names("run/").len(), 4);
        assert!(names("absent/*.png").is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn un_nom_pris_donne_le_suivant() {
        let root = project("nom");
        let take = |n: &str| claim(&root, "runs", "main", "worktrees", n).unwrap();
        assert_eq!(take("bandit"), "bandit");
        assert_eq!(take("bandit"), "bandit-2");
        git(&root.join("main"), &["branch", "moine"]).unwrap();
        assert_eq!(take("moine"), "moine-2", "une branche de ce nom existe");
        assert!(claim(&root, "runs", "main", "worktrees", "../x").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn un_worktree_se_cree_une_fois_et_se_reprend() {
        let root = project("arbre");
        let make = || worktree(&root, "main", "worktrees/bandit", "bandit", "main");
        assert!(make().unwrap());
        assert!(root.join("worktrees/bandit/a.txt").exists());
        assert!(!make().unwrap());
        // Retiré après la fusion, il renaît de `main` au tour suivant.
        git(&root.join("main"), &["worktree", "remove", "../worktrees/bandit"]).unwrap();
        git(&root.join("main"), &["branch", "-D", "bandit"]).unwrap();
        assert!(make().unwrap());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn un_port_pris_ou_interdit_est_saute() {
        let held = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = held.local_addr().unwrap().port();
        assert!(!port_free(port));
        assert!(process_port(port, port, vec![]).is_err());
        drop(held);
        assert!(process_port(port, port, vec![port]).is_err());
    }
}
