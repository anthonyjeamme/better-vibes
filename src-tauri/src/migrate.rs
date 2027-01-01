//! Passer un projet à l'ancienne — le dépôt à la racine — au conteneur.
//!
//! **Rien n'est copié ni cloné : tout est renommé**, sur le même disque. Ce qui
//! n'est pas commité, ce que git ignore, l'index, les remises : tout suit, parce
//! que rien n'est relu. Le dossier du projet, lui, ne bouge pas : son identifiant
//! vient de son chemin (`projects::id_for`), et ses secrets, ses conversations et
//! ses réglages y sont attachés.
//!
//! **Chaque geste est noté avant d'être fait**, dans `JOURNAL`, à la racine.
//! Un refus de Windows, une coupure, un état git qui diffère à l'arrivée : on
//! défait dans l'ordre inverse. Un journal resté là après un arrêt brutal se
//! défait de la même façon (`undo`).
//!
//! Ce qui n'est **pas** fait : aucun commit, aucun changement de l'index. Les
//! fichiers personnels que le dépôt versionne y restent, et on les nomme.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::git::git;
use crate::held::held;
use crate::jsonfile::DIR;
use crate::layout::{Layout, WORKSPACE};
use crate::projects::{root_of, SharedStore};
use crate::worktrees::{entries, same, seen_from};

const JOURNAL: &str = ".better-vibes-migration.json";
/// Là où le dépôt se rassemble, avant de s'appeler `main` : il peut contenir
/// lui-même un dossier `main`.
const STAGING: &str = ".better-vibes-main";

/// Ce qui appartient au poste, dans `.better-vibes/`.
const PERSONAL: [&str; 12] = [
    "conversations.json",
    "archived.json",
    "usage.jsonl",
    "settings.json",
    "notes.md",
    "captures.md",
    "captures",
    "attachments",
    "logs",
    "runs",
    "chantiers",
    WORKSPACE,
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Move {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// Le projet est déjà un conteneur, ou n'est pas un dépôt.
    pub needed: bool,
    /// Une migration interrompue attend d'être défaite.
    pub interrupted: bool,
    pub blockers: Vec<String>,
    pub worktrees: Vec<Move>,
    /// Fichiers modifiés ou nouveaux, dépôt et worktrees confondus.
    pub changes: usize,
    /// Fichiers personnels que le dépôt versionne : ils y restent.
    pub tracked: Vec<String>,
    /// `node_modules` garde des chemins entiers : à réinstaller.
    pub reinstall: bool,
}

/// Un geste fait, et comment le défaire.
#[derive(Debug, Clone, Serialize, Deserialize)]
enum Step {
    Rename { from: PathBuf, to: PathBuf },
    /// Créé par nous : fichier copié, ou dossier à retirer s'il est vide.
    Made { path: PathBuf },
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Journal {
    steps: Vec<Step>,
}

struct Hand {
    root: PathBuf,
    journal: Journal,
}

impl Hand {
    fn note(&mut self, step: Step) -> Result<(), String> {
        self.journal.steps.push(step);
        let body = serde_json::to_string_pretty(&self.journal).map_err(|e| e.to_string())?;
        crate::fsx::write_atomic(self.root.join(JOURNAL), body).map_err(|e| format!("journal : {e}"))
    }

    fn rename(&mut self, from: &Path, to: &Path) -> Result<(), String> {
        // `rename` remplace un fichier en silence : jamais ici.
        if to.exists() {
            return Err(format!("{} existe déjà", to.display()));
        }
        if let Some(dir) = to.parent() {
            self.folder(dir)?;
        }
        self.note(Step::Rename { from: from.into(), to: to.into() })?;
        std::fs::rename(from, to).map_err(|e| format!("{} ne se déplace pas ({e}) : un programme l'utilise sans doute", from.display()))
    }

    fn folder(&mut self, dir: &Path) -> Result<(), String> {
        if dir.is_dir() {
            return Ok(());
        }
        if let Some(up) = dir.parent() {
            self.folder(up)?;
        }
        self.note(Step::Made { path: dir.into() })?;
        std::fs::create_dir(dir).map_err(|e| format!("{} : {e}", dir.display()))
    }

    fn copy(&mut self, from: &Path, to: &Path) -> Result<(), String> {
        if to.exists() {
            return Err(format!("{} existe déjà", to.display()));
        }
        self.note(Step::Made { path: to.into() })?;
        std::fs::copy(from, to).map(|_| ()).map_err(|e| format!("{} : {e}", from.display()))
    }
}

fn undo_steps(root: &Path, journal: &Journal) -> Result<(), String> {
    let mut wrong = Vec::new();
    for step in journal.steps.iter().rev() {
        let done = match step {
            // Noté avant d'être fait : il peut ne pas avoir eu lieu.
            Step::Rename { from, to } if to.exists() && !from.exists() => std::fs::rename(to, from),
            Step::Rename { from, to } if to.exists() => {
                Err(std::io::Error::other(format!("{} est réapparu", from.display())))
            }
            Step::Made { path } if path.is_dir() => match std::fs::remove_dir(path) {
                // Quelque chose y est né entre-temps : on le garde.
                Err(_) if path.read_dir().is_ok_and(|mut d| d.next().is_some()) => Ok(()),
                r => r,
            },
            Step::Made { path } if path.exists() => std::fs::remove_file(path),
            _ => Ok(()),
        };
        if let Err(e) = done {
            wrong.push(e.to_string());
        }
    }
    if wrong.is_empty() {
        repair(root, root)?;
        std::fs::remove_file(root.join(JOURNAL)).map_err(|e| e.to_string())
    } else {
        Err(format!("retour arrière incomplet, {JOURNAL} garde la liste : {}", wrong.join(" ; ")))
    }
}

/// Redit à git où sont le dépôt et ses worktrees. Chaque worktree sait où était
/// son dépôt, et l'inverse : les deux bouts sont à refaire.
fn repair(root: &Path, repo: &Path) -> Result<(), String> {
    let journal: Journal = std::fs::read_to_string(root.join(JOURNAL))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let mut places: BTreeSet<PathBuf> = entries(repo)?.into_iter().skip(1).map(|e| e.path).collect();
    for s in &journal.steps {
        if let Step::Rename { from, to } = s {
            places.extend([from.clone(), to.clone()]);
        }
    }
    let linked: Vec<String> =
        places.iter().filter(|p| p.join(".git").is_file()).map(|p| p.to_string_lossy().to_string()).collect();
    if linked.is_empty() {
        return Ok(());
    }
    let mut args = vec!["worktree", "repair"];
    args.extend(linked.iter().map(String::as_str));
    git(repo, &args).map(|_| ())
}

// --------------------------------------------------------------- l'état git

/// Ce qui doit être identique avant et après.
#[derive(Debug, PartialEq)]
struct Proof {
    refs: String,
    stash: String,
    /// Par worktree : `HEAD`, puis ses lignes d'état.
    trees: BTreeMap<String, (String, BTreeSet<String>)>,
}

/// Ces lignes-là ont le droit de disparaître : un worktree sorti du dépôt, un
/// fichier personnel non suivi parti à la racine.
fn leaves(line: &str, out: &[String]) -> bool {
    line.strip_prefix("?? ").is_some_and(|p| {
        let p = p.trim_matches('"');
        out.iter().any(|o| p == o || p.starts_with(&format!("{o}/")))
    })
}

fn proof(repo: &Path, out: &[String]) -> Result<Proof, String> {
    let mut trees = BTreeMap::new();
    for (n, e) in entries(repo)?.into_iter().enumerate() {
        if !e.path.join(".git").exists() {
            continue;
        }
        let status = git(&e.path, &["-c", "core.quotepath=off", "--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])?;
        let lines = status.lines().filter(|l| n > 0 || !leaves(l, out)).map(str::to_string).collect();
        // Le nom que git lui donne : il ne dépend ni de sa place ni de son rang.
        let id = name(Path::new(git(&e.path, &["rev-parse", "--absolute-git-dir"])?.trim()));
        trees.insert(format!("{id} {}", e.branch.unwrap_or_default()), (e.head, lines));
    }
    Ok(Proof {
        refs: git(repo, &["for-each-ref"])?,
        stash: git(repo, &["stash", "list", "--format=%H"])?,
        trees,
    })
}

// ------------------------------------------------------------------ le plan

/// Où va chaque worktree qui n'est pas déjà à sa place.
fn trips(at: &Layout) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let project = at.root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let home = at.worktrees_dir();
    let mut all: Vec<PathBuf> =
        entries(&at.root)?.into_iter().skip(1).map(|e| e.path).filter(|p| p.join(".git").exists()).collect();
    all.sort();
    let mut taken: BTreeSet<String> = all
        .iter()
        .filter(|p| p.parent().is_some_and(|d| same(d, &home)))
        .map(|p| name(p).to_lowercase())
        .collect();
    let mut out = Vec::new();
    for path in all {
        if path.parent().is_some_and(|d| same(d, &home)) {
            continue;
        }
        let full = name(&path);
        // `kidgame-eau`, rangé dans `kidgame`, s'appelle `eau`.
        let short = full.strip_prefix(&format!("{project}-")).unwrap_or(&full).to_string();
        let free = [short.clone(), full.clone()]
            .into_iter()
            .chain((2..100).map(|n| format!("{short}-{n}")))
            .find(|n| !taken.contains(&n.to_lowercase()) && !home.join(n).exists())
            .ok_or("aucun nom de worktree libre")?;
        taken.insert(free.to_lowercase());
        out.push((path, home.join(free)));
    }
    Ok(out)
}

fn name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

fn tracked(repo: &Path) -> BTreeSet<String> {
    git(repo, &["-c", "core.quotepath=off", "ls-files", DIR])
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.strip_prefix(&format!("{DIR}/")).map(str::to_string))
        .collect()
}

pub fn plan(root: &Path) -> Result<Plan, String> {
    let at = Layout::of(root);
    if root.join(JOURNAL).exists() {
        return Ok(Plan { interrupted: true, ..Default::default() });
    }
    if !root.join(".git").exists() {
        return Ok(Plan::default());
    }
    let mut blockers = Vec::new();
    if !root.join(".git").is_dir() {
        blockers.push("Ce dossier est lui-même le worktree d'un autre projet.".into());
        return Ok(Plan { needed: true, blockers, ..Default::default() });
    }
    if root.join(".gitmodules").exists() {
        blockers.push("Le dépôt a des sous-modules : non pris en charge.".into());
    }
    if root.join(STAGING).exists() {
        blockers.push(format!("{STAGING} existe déjà."));
    }
    let spot = at.worktrees.split('/').next().unwrap_or_default();
    if !git(root, &["ls-files", "--", spot])?.trim().is_empty() {
        blockers.push(format!("Le dépôt versionne déjà un dossier {spot}/."));
    }
    if spot == "main" {
        blockers.push("workspace.yaml range les worktrees dans main/.".into());
    }
    let all = entries(root)?;
    for e in &all {
        if e.path.join(".git").exists() {
            let dir = git(&e.path, &["rev-parse", "--absolute-git-dir"])?;
            let dir = Path::new(dir.trim());
            let busy = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "index.lock"];
            if busy.iter().any(|b| dir.join(b).exists()) {
                blockers.push(format!("Une opération git est en cours dans {}.", name(&e.path)));
            }
        }
    }
    let changes = all
        .iter()
        .filter_map(|e| git(&e.path, &["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]).ok())
        .map(|s| s.lines().count())
        .sum();
    let known = tracked(root);
    Ok(Plan {
        needed: true,
        interrupted: false,
        blockers,
        worktrees: trips(&at)?
            .into_iter()
            .map(|(from, to)| Move { from: seen_from(root, &from), to: seen_from(root, &to) })
            .collect(),
        changes,
        tracked: PERSONAL
            .iter()
            .filter(|p| known.iter().any(|t| t == *p || t.starts_with(&format!("{p}/"))))
            .map(|p| p.to_string())
            .collect(),
        reinstall: root.join("node_modules").is_dir(),
    })
}

// ------------------------------------------------------------------ le geste

pub fn apply(root: &Path) -> Result<(), String> {
    let p = plan(root)?;
    if p.interrupted {
        return Err("Une migration interrompue attend : il faut d'abord la défaire.".into());
    }
    if !p.needed {
        return Err("Ce projet est déjà rangé, ou n'est pas un dépôt.".into());
    }
    if let Some(b) = p.blockers.first() {
        return Err(b.clone());
    }
    let mut hand = Hand { root: root.to_path_buf(), journal: Journal::default() };
    match go(&mut hand) {
        Ok(()) => std::fs::remove_file(root.join(JOURNAL)).map_err(|e| e.to_string()),
        Err(e) => match undo_steps(root, &hand.journal) {
            Ok(()) => Err(format!("{e}. Tout est revenu comme avant.")),
            Err(u) => Err(format!("{e}. {u}")),
        },
    }
}

fn go(hand: &mut Hand) -> Result<(), String> {
    let root = hand.root.clone();
    let at = Layout::of(&root);
    let trips = trips(&at)?;
    let known = tracked(&root);

    let mut out: Vec<String> = PERSONAL.iter().map(|p| format!("{DIR}/{p}")).collect();
    out.extend(trips.iter().map(|(from, _)| seen_from(&root, from)));
    out.extend([at.worktrees.clone(), JOURNAL.to_string(), STAGING.to_string()]);
    let before = proof(&root, &out)?;

    // Les worktrees d'abord : certains sont dans le dépôt, et n'ont pas à le suivre.
    for (from, to) in &trips {
        hand.rename(from, to)?;
    }

    let spot = at.worktrees.split('/').next().unwrap_or_default().to_string();
    let staging = root.join(STAGING);
    hand.folder(&staging)?;
    let mut children: Vec<PathBuf> = std::fs::read_dir(&root)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .filter(|p| ![JOURNAL, STAGING, spot.as_str()].contains(&name(p).as_str()))
        .collect();
    // `.git` en dernier : jusque-là, le dossier reste un dépôt pour tout le monde.
    children.sort_by_key(|p| name(p) == ".git");
    for c in &children {
        hand.rename(c, &staging.join(name(c)))?;
    }
    let repo = root.join("main");
    hand.rename(&staging, &repo)?;

    personal(hand, &repo, &known)?;
    repair(&root, &repo)?;

    let after = proof(&repo, &out)?;
    if before != after {
        return Err("L'état git n'est pas le même à l'arrivée".into());
    }
    Ok(())
}

/// Sort du dépôt ce qui appartient au poste. Ce qu'il versionne y reste ; un
/// fichier (réglages, notes…) est en plus copié, pour que l'application
/// continue de le lire là où il vit désormais.
fn personal(hand: &mut Hand, repo: &Path, known: &BTreeSet<String>) -> Result<(), String> {
    let (here, there) = (repo.join(DIR), hand.root.join(DIR));
    hand.folder(&there)?;
    for item in PERSONAL {
        let from = here.join(item);
        if from.is_dir() {
            sort(hand, &from, &there.join(item), item, known)?;
        } else if from.is_file() {
            if known.contains(item) {
                hand.copy(&from, &there.join(item))?;
            } else {
                hand.rename(&from, &there.join(item))?;
            }
        }
    }
    if !there.join(WORKSPACE).exists() {
        let to = there.join(WORKSPACE);
        hand.note(Step::Made { path: to.clone() })?;
        let text = "# Propre à ce poste, hors de git. Voir docs/structure.md de Better Vibes.\n\
                    format: 1\nkind: workspace\n\npaths:\n  main: main\n  worktrees: worktrees\n";
        crate::fsx::write_atomic(to, text).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Un dossier que le dépôt ne connaît pas part d'un bloc ; sinon, fichier par
/// fichier, en laissant ceux qu'il versionne.
fn sort(hand: &mut Hand, from: &Path, to: &Path, rel: &str, known: &BTreeSet<String>) -> Result<(), String> {
    if !known.iter().any(|t| t.starts_with(&format!("{rel}/"))) {
        return hand.rename(from, to);
    }
    let children: Vec<PathBuf> = std::fs::read_dir(from).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).collect();
    for c in children {
        let sub = format!("{rel}/{}", name(&c));
        if known.contains(&sub) {
            continue;
        }
        if c.is_dir() {
            sort(hand, &c, &to.join(name(&c)), &sub, known)?;
        } else {
            hand.rename(&c, &to.join(name(&c)))?;
        }
    }
    Ok(())
}

pub fn undo(root: &Path) -> Result<(), String> {
    let text = std::fs::read_to_string(root.join(JOURNAL)).map_err(|_| "Rien à défaire.".to_string())?;
    let journal = serde_json::from_str(&text).map_err(|e| format!("{JOURNAL} illisible : {e}"))?;
    undo_steps(root, &journal)
}

// -------------------------------------------------------------- commandes

/// Ce que l'application fait tourner dans ce projet, et qui retiendrait ses
/// fichiers.
fn running(app: &tauri::AppHandle, project_id: &str, root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let services: Vec<String> = crate::services::known_of(&app.state::<crate::services::Supervisor>(), project_id)
        .into_iter()
        .filter(|(_, code)| code.is_none())
        .map(|(id, _)| id)
        .collect();
    if !services.is_empty() {
        out.push(format!("Des services ou commandes tournent : {}.", services.join(", ")));
    }
    let busy = crate::agent::busy_in(app, project_id);
    if busy > 0 {
        out.push(format!("Des agents travaillent dans ce projet ({busy})."));
    }
    let inner = held(&app.state::<SharedStore>())
        .sorted()
        .into_iter()
        .filter(|p| p.path != root && p.path.starts_with(root))
        .map(|p| p.name)
        .collect::<Vec<_>>();
    if !inner.is_empty() {
        out.push(format!("Un autre projet est déclaré à l'intérieur : {}.", inner.join(", ")));
    }
    out
}

#[tauri::command]
pub async fn migration_plan(app: tauri::AppHandle, project_id: String) -> Result<Plan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = root_of(&app.state::<SharedStore>(), &project_id)?;
        let mut p = plan(&root)?;
        if p.needed || p.interrupted {
            p.blockers.extend(running(&app, &project_id, &root));
        }
        Ok(p)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `undo` : défaire une migration interrompue.
#[tauri::command]
pub async fn migration_run(app: tauri::AppHandle, project_id: String, undo: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = root_of(&app.state::<SharedStore>(), &project_id)?;
        if let Some(b) = running(&app, &project_id, &root).first() {
            return Err(b.clone());
        }
        crate::agent::rest_in(&app, &project_id);
        let done = if undo { self::undo(&root) } else { apply(&root) };
        let _ = app.emit("service://changed", &project_id);
        done
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktrees::tests::{commit, repo, scratch};

    fn put(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    /// Tous les fichiers sous `dir`, hors de `.git`, avec leur contenu.
    fn all(dir: &Path) -> BTreeMap<String, Vec<u8>> {
        fn walk(base: &Path, dir: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if e.file_name() == ".git" {
                    continue;
                }
                if p.is_dir() {
                    walk(base, &p, out);
                } else {
                    out.insert(p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"), std::fs::read(&p).unwrap());
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(dir, dir, &mut out);
        out
    }

    /// Un projet à l'ancienne, avec tout ce qui peut se perdre : un worktree à
    /// côté, un autre dans le dépôt, du travail non commité, indexé, remisé,
    /// ignoré, et un dossier `main` à lui.
    fn old(name: &str) -> PathBuf {
        let root = scratch(name).join("jeu");
        repo(&root);
        put(&root, ".gitignore", "ignoré/\n");
        put(&root, "main/x.txt", "x");
        put(&root, ".better-vibes/services.json", r#"{"services":[{"id":"web","name":"Web","command":"serve"}]}"#);
        put(&root, ".better-vibes/notes.md", "notes");
        put(&root, ".better-vibes/captures/suivie.png", "1");
        commit(&root, "deux");
        put(&root, "a.txt", "remisé");
        git(&root, &["stash"]).unwrap();
        put(&root, "a.txt", "modifié");
        put(&root, "b.txt", "indexé");
        git(&root, &["add", "b.txt"]).unwrap();
        put(&root, "é t.txt", "nouveau");
        put(&root, "ignoré/gros.bin", "gros");
        put(&root, ".better-vibes/captures/neuve.png", "2");
        put(&root, ".better-vibes/settings.json", "{}");
        put(&root, ".better-vibes/brouillon.js", "3");
        git(&root, &["worktree", "add", "-q", "-b", "eau", "../jeu-eau"]).unwrap();
        git(&root, &["worktree", "add", "-q", "--detach", "livraison"]).unwrap();
        put(root.parent().unwrap(), "jeu-eau/a.txt", "dans l'eau");
        root
    }

    #[test]
    fn rien_ne_se_perd() {
        let root = old("tout");
        let p = plan(&root).unwrap();
        assert!(p.needed && p.blockers.is_empty(), "{:?}", p.blockers);
        assert_eq!(p.worktrees.iter().map(|m| m.to.as_str()).collect::<Vec<_>>(), ["worktrees/livraison", "worktrees/eau"]);
        assert_eq!(p.tracked, ["notes.md", "captures"]);
        apply(&root).unwrap();

        let at = Layout::of(&root);
        assert_eq!(at.repo, "main");
        let read = |rel: &str| std::fs::read_to_string(root.join(rel)).unwrap_or_else(|e| panic!("{rel} : {e}"));
        assert_eq!(read("main/a.txt"), "modifié");
        assert_eq!(read("main/main/x.txt"), "x");
        assert_eq!(read("main/é t.txt"), "nouveau");
        assert_eq!(read("main/ignoré/gros.bin"), "gros");
        assert_eq!(read("main/.better-vibes/brouillon.js"), "3");
        assert_eq!(read("main/.better-vibes/captures/suivie.png"), "1");
        assert_eq!(read(".better-vibes/captures/neuve.png"), "2");
        assert_eq!((read(".better-vibes/notes.md"), read("main/.better-vibes/notes.md")), ("notes".into(), "notes".into()));
        assert!(root.join(".better-vibes/settings.json").exists() && !root.join("main/.better-vibes/settings.json").exists());
        assert_eq!(read("worktrees/eau/a.txt"), "dans l'eau");
        assert!(!root.join(JOURNAL).exists() && !root.join(STAGING).exists());

        let main = root.join("main");
        let status = git(&main, &["-c", "core.quotepath=off", "status", "--porcelain"]).unwrap();
        for l in [" M a.txt", "A  b.txt", "?? \"é t.txt\""] {
            assert!(status.lines().any(|s| s == l), "{l} absent de {status}");
        }
        assert_eq!(git(&main, &["stash", "list"]).unwrap().lines().count(), 1);
        let trees = crate::worktrees::list(&root).unwrap();
        assert_eq!(trees.len(), 3);
        assert!(trees.iter().all(|t| !t.misplaced && !t.missing), "{trees:?}");
        // Les deux bouts du lien : on commite depuis le worktree déplacé.
        commit(&root.join("worktrees/eau"), "depuis l'eau");
        assert!(!plan(&root).unwrap().needed);
        assert_eq!(crate::layout::read::<crate::services::Service>(&root, &crate::services::SERVICES).unwrap()[0].dir, "main");
    }

    #[test]
    fn un_refus_remet_tout_en_place() {
        let root = old("refus");
        let base = root.parent().unwrap().to_path_buf();
        let before = all(&base);
        let was = proof(&root, &[]).unwrap();
        // Fait, puis défait comme après un refus au dernier moment.
        let mut hand = Hand { root: root.clone(), journal: Journal::default() };
        go(&mut hand).unwrap();
        assert!(plan(&root).unwrap().interrupted, "le journal est là tant que ce n'est pas fini");
        assert!(apply(&root).is_err());
        undo(&root).unwrap();
        assert_eq!(all(&base), before);
        assert_eq!(proof(&root, &[]).unwrap(), was);
        commit(&base.join("jeu-eau"), "le lien tient");
    }

    #[test]
    #[cfg(windows)]
    fn un_fichier_tenu_fait_tout_revenir() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = old("tenu");
        let base = root.parent().unwrap().to_path_buf();
        let before = all(&base);
        let lock = std::fs::OpenOptions::new().read(true).share_mode(1).open(root.join("main/x.txt")).unwrap();
        let said = apply(&root).unwrap_err();
        drop(lock);
        assert!(said.contains("comme avant"), "{said}");
        assert_eq!(all(&base), before);
        assert!(!root.join(JOURNAL).exists());
    }

    #[test]
    fn ce_qui_bloque_se_dit() {
        let root = old("bloque");
        put(&root, "worktrees/suivi.txt", "x");
        git(&root, &["add", "worktrees"]).unwrap();
        std::fs::write(root.join(".git/MERGE_HEAD"), "x").unwrap();
        assert_eq!(plan(&root).unwrap().blockers.len(), 2);
        assert!(apply(&root).is_err() && root.join(".git").is_dir());
        assert!(plan(&root.with_file_name("jeu-eau")).unwrap().blockers[0].contains("lui-même"));
    }

    /// L'aperçu seul, qui ne fait que lire :
    /// `BV_PLAN=<dossier> cargo test montre_un_plan -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn montre_un_plan() {
        let root = PathBuf::from(std::env::var("BV_PLAN").unwrap());
        println!("{:#?}", plan(&root).unwrap());
        println!("{:#?}", crate::worktrees::list(&root).unwrap());
    }

    /// Sur une copie d'un vrai projet :
    /// `BV_MIGRATE=<dossier> cargo test migre_une_copie -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn migre_une_copie() {
        let root = PathBuf::from(std::env::var("BV_MIGRATE").unwrap());
        println!("{:#?}", plan(&root).unwrap());
        fn count(d: &Path) -> usize {
            let inner = std::fs::read_dir(d).into_iter().flatten().flatten().filter(|e| e.file_name() != ".git");
            inner.map(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { count(&e.path()) } else { 1 }).sum()
        }
        let before = count(&root);
        let started = std::time::Instant::now();
        apply(&root).unwrap();
        println!("migré en {:?} ; fichiers {before} → {}", started.elapsed(), count(&root));
        println!("{:#?}", crate::worktrees::list(&root).unwrap());
    }
}
