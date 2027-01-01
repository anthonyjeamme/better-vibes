//! Les worktrees d'un projet : où ils sont, où ils en sont, où les créer.
//!
//! **C'est git qui les liste**, pas un parcours de dossiers : un worktree posé à
//! côté du projet ou caché dans `.claude/` est justement celui qu'on ne
//! trouverait pas. Leur place est `<projet>/worktrees/<nom>` (`layout.rs`) ;
//! partout ailleurs, il est mal rangé, et on le dit.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::Manager;

use crate::git::git;
use crate::layout::Layout;
use crate::projects::{root_of, SharedStore};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tree {
    pub name: String,
    /// Relatif à la racine s'il est dans le projet, entier sinon.
    pub path: String,
    /// `None` : aucune branche, un commit seul.
    pub branch: Option<String>,
    pub head: String,
    /// Le dépôt lui-même, pas un worktree à côté.
    pub main: bool,
    /// Le dépôt d'où il vient, relatif à la racine.
    pub repo: String,
    /// Fichiers modifiés ou nouveaux.
    pub changes: usize,
    /// Commits qu'aucun dépôt distant n'a. `None` : pas de dépôt distant.
    pub unpushed: Option<u32>,
    pub misplaced: bool,
    /// Git le connaît, le dossier n'est plus là.
    pub missing: bool,
}

/// Une entrée de `git worktree list --porcelain`.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Entry {
    pub path: PathBuf,
    pub head: String,
    pub branch: Option<String>,
}

pub(crate) fn entries(repo: &Path) -> Result<Vec<Entry>, String> {
    Ok(parse(&git(repo, &["worktree", "list", "--porcelain"])?))
}

fn parse(raw: &str) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    for line in raw.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            out.push(Entry { path: PathBuf::from(p), ..Default::default() });
        } else if let Some(e) = out.last_mut() {
            if let Some(h) = line.strip_prefix("HEAD ") {
                e.head = h.to_string();
            } else if let Some(b) = line.strip_prefix("branch ") {
                e.branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
            }
        }
    }
    out
}

/// Le même dossier, quelle que soit la façon de l'écrire.
pub(crate) fn same(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// `path` vu de `root`, en `/` ; entier s'il est dehors.
pub(crate) fn seen_from(root: &Path, path: &Path) -> String {
    let rel = match (path.canonicalize(), root.canonicalize()) {
        (Ok(p), Ok(r)) => p.strip_prefix(&r).ok().map(Path::to_path_buf),
        _ => path.strip_prefix(root).ok().map(Path::to_path_buf),
    };
    rel.unwrap_or_else(|| path.to_path_buf()).to_string_lossy().replace('\\', "/")
}

/// Les dépôts dont on montre les worktrees : celui du projet, ou, dans un
/// dossier qui en rassemble plusieurs, chacun de ses dépôts directs.
fn repos(at: &Layout) -> Vec<PathBuf> {
    let repo = at.repo_dir();
    if repo.join(".git").exists() {
        return vec![repo];
    }
    let mut out: Vec<PathBuf> = std::fs::read_dir(&at.root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        // Un `.git` qui est un fichier, c'est un worktree : son dépôt le listera.
        .filter(|p| p.join(".git").is_dir())
        .collect();
    out.sort();
    out
}

fn look(at: &Layout, repo: &Path, n: usize, e: Entry) -> Tree {
    let missing = !e.path.join(".git").exists();
    let main = n == 0;
    let (changes, unpushed) = if missing {
        (0, None)
    } else {
        // Sans verrou : lire l'état ne doit pas gêner l'agent qui commite là.
        let changes = git(&e.path, &["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]).map_or(0, |s| s.lines().count());
        let remote = git(&e.path, &["remote"]).is_ok_and(|r| !r.trim().is_empty());
        let unpushed = remote
            .then(|| git(&e.path, &["rev-list", "--count", "HEAD", "--not", "--remotes"]).ok()?.trim().parse().ok())
            .flatten();
        (changes, unpushed)
    };
    let in_place = e.path.parent().is_some_and(|p| same(p, &at.worktrees_dir()));
    Tree {
        name: e.path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        path: seen_from(&at.root, &e.path),
        branch: e.branch,
        head: e.head.chars().take(7).collect(),
        main,
        repo: seen_from(&at.root, repo),
        changes,
        unpushed,
        misplaced: !main && !missing && !in_place,
        missing,
    }
}

pub fn list(root: &Path) -> Result<Vec<Tree>, String> {
    let at = Layout::of(root);
    let mut out = Vec::new();
    for repo in repos(&at) {
        // Chacun demande quatre processus : côte à côte, seize tiennent dans le
        // temps d'un seul.
        let found: Vec<Tree> = std::thread::scope(|s| {
            let hands: Vec<_> = entries(&repo)?
                .into_iter()
                .enumerate()
                .map(|(n, e)| {
                    let (at, repo) = (&at, &repo);
                    s.spawn(move || look(at, repo, n, e))
                })
                .collect();
            Ok::<_, String>(hands.into_iter().filter_map(|h| h.join().ok()).collect())
        })?;
        out.extend(found);
    }
    Ok(out)
}

/// Crée `<projet>/worktrees/<nom>`, sur la branche du même nom. Rend son
/// chemin, relatif à la racine.
pub fn create(root: &Path, name: &str, from: &str, repo: &str) -> Result<String, String> {
    let at = Layout::of(root);
    let all = repos(&at);
    let repo = match (all.as_slice(), repo.trim()) {
        ([], _) => return Err("ce projet n'a pas de dépôt git".into()),
        ([one], "") => one.clone(),
        (many, wanted) => many.iter().find(|r| !wanted.is_empty() && seen_from(root, r) == wanted).cloned().ok_or_else(|| {
            let names: Vec<_> = many.iter().map(|r| seen_from(root, r)).collect();
            format!("précise le dépôt (`repo`) parmi : {}", names.join(", "))
        })?,
    };
    if !crate::process::plain(name) {
        return Err(format!("nom refusé : « {name} ». Lettres sans accent, chiffres et tirets."));
    }
    let folder = format!("{}/{name}", at.worktrees);
    let from = if from.trim().is_empty() { "HEAD" } else { from.trim() };
    // À l'ancienne, `worktrees/` est dans le dépôt : sans ça, git le montrerait
    // comme du travail à commiter. Noté chez git, pas dans le `.gitignore` de
    // l'équipe.
    if !at.split() && same(&repo, root) {
        exclude(&repo, &format!("/{}/", at.worktrees))?;
    }
    let fresh = crate::process::worktree(root, &seen_from(root, &repo), &folder, name, from)?;
    if !fresh {
        return Err(format!("{folder} existe déjà"));
    }
    Ok(folder)
}

fn exclude(repo: &Path, rule: &str) -> Result<(), String> {
    let path = repo.join(git(repo, &["rev-parse", "--git-path", "info/exclude"])?.trim());
    let mut text = std::fs::read_to_string(&path).unwrap_or_default();
    if text.lines().any(|l| l.trim() == rule) {
        return Ok(());
    }
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(rule);
    text.push('\n');
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    crate::fsx::write_atomic(&path, text).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn worktrees_list(app: tauri::AppHandle, project_id: String) -> Result<Vec<Tree>, String> {
    tauri::async_runtime::spawn_blocking(move || list(&root_of(&app.state::<SharedStore>(), &project_id)?))
        .await
        .map_err(|e| format!("lecture interrompue : {e}"))?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bv-trees-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Un dépôt avec un commit, et un distant qui l'a.
    pub(crate) fn repo(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.email", "t@t"],
            &["config", "user.name", "t"],
            &["config", "core.autocrlf", "false"],
        ] {
            git(dir, args).unwrap();
        }
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        commit(dir, "un");
        let bare = dir.with_file_name(format!("{}.distant", dir.file_name().unwrap().to_string_lossy()));
        git(dir, &["init", "-q", "--bare", &bare.to_string_lossy()]).unwrap();
        git(dir, &["remote", "add", "origin", &bare.to_string_lossy()]).unwrap();
        git(dir, &["push", "-q", "-u", "origin", "main"]).unwrap();
    }

    pub(crate) fn commit(dir: &Path, what: &str) {
        git(dir, &["add", "-A"]).unwrap();
        git(dir, &["commit", "-q", "-m", what]).unwrap();
    }

    #[test]
    fn chacun_dit_ou_il_en_est() {
        let root = scratch("liste");
        repo(&root.join("main"));
        assert_eq!(create(&root, "bien", "", "").unwrap(), "worktrees/bien");
        assert!(create(&root, "bien", "", "").is_err(), "déjà là");
        assert!(create(&root, "../x", "", "").is_err());
        git(&root.join("main"), &["worktree", "add", "-q", "--detach", "../ailleurs"]).unwrap();
        git(&root.join("main"), &["worktree", "add", "-q", "-b", "perdu", "../worktrees/perdu"]).unwrap();
        std::fs::remove_dir_all(root.join("worktrees/perdu")).unwrap();
        let bien = root.join("worktrees/bien");
        std::fs::write(bien.join("b.txt"), "b").unwrap();
        commit(&bien, "deux");
        std::fs::write(bien.join("a.txt"), "modifié").unwrap();
        std::fs::write(bien.join("c.txt"), "c").unwrap();

        let all = list(&root).unwrap();
        let of = |n: &str| all.iter().find(|t| t.name == n).unwrap();
        assert!(all[0].main && !all[0].misplaced && all[0].path == "main");
        let b = of("bien");
        assert_eq!((b.changes, b.unpushed, b.misplaced, b.branch.as_deref()), (2, Some(1), false, Some("bien")));
        let a = of("ailleurs");
        assert!(a.misplaced && a.branch.is_none() && a.unpushed == Some(0));
        assert!(of("perdu").missing && !of("perdu").misplaced);
    }

    #[test]
    fn a_l_ancienne_le_dossier_ne_salit_pas_le_depot() {
        let base = scratch("ancien");
        let root = base.join("p");
        repo(&root);
        create(&root, "essai", "", "").unwrap();
        git(&root, &["worktree", "add", "-q", "-b", "voisin", "../p-voisin"]).unwrap();
        assert_eq!(git(&root, &["status", "--porcelain"]).unwrap(), "");
        let all = list(&root).unwrap();
        assert!(!all.iter().find(|t| t.name == "essai").unwrap().misplaced);
        let v = all.iter().find(|t| t.name == "p-voisin").unwrap();
        assert!(v.misplaced && Path::new(&v.path).is_absolute());
    }

    #[test]
    fn plusieurs_depots_se_nomment() {
        let root = scratch("plusieurs");
        repo(&root.join("api"));
        repo(&root.join("front"));
        assert!(create(&root, "x", "", "").unwrap_err().contains("api, front"));
        create(&root, "x", "", "api").unwrap();
        let all = list(&root).unwrap();
        assert_eq!(all.iter().filter(|t| t.repo == "api").count(), 2);
    }
}
