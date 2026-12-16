//! Git: what makes a closure consultable.
//!
//! A “finished” task is only a word in a file. A commit is an **inspectable
//! artefact** — you can reopen it, read it, undo it.
//!
//! Three rules held here:
//!   - the application commits, never the agent;
//!   - at the moment of human approval, never at the end of a turn;
//!   - we only commit what has been **shown**.
//!
//! And one reality we can't assume away: **a project holds N repositories**. A
//! working folder may not be versioned itself and hold thirty repositories,
//! sometimes nested. The repository owning a file is therefore *the deepest one
//! containing it*, and everything here reasons per repository.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;
use crate::held::held;

/// How deep we look for repositories. Past that we assume we're in data, not in
/// code.
const MAX_DEPTH: usize = 4;

const SKIP: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".git",
    ".cache",
    "vendor",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// Short code from `git status --porcelain`: `M`, `A`, `??`, `D`…
    pub status: String,
    /// Path relative **to the repository**.
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    /// Path relative to the project root. Empty = the root itself.
    pub path: String,
    pub name: String,
    pub branch: String,
    /// Commits ahead of the remote branch. `null` if there's no tracking.
    pub ahead: Option<u32>,
    /// Commits the remote has and we don't — **as of the last fetch**.
    ///
    /// It reads the same ref as `ahead`, the other way round, and that ref only
    /// moves when someone fetches. So this number is free, and it is stale by
    /// construction: it says what we last heard, never what is true now. That's
    /// why fetching is a gesture of its own and not something the panel does
    /// behind you every two seconds — see `git_fetch`.
    pub behind: Option<u32>,
    /// A branch that has never been pushed: the commits a first push would
    /// carry. `null` as soon as there is a tracking — `ahead` says it then.
    ///
    /// Without it a new branch read as “nothing to push”: `ahead` is counted
    /// against a tracking that doesn't exist yet, so it was `null`, and the
    /// button only showed for a number above zero.
    pub unpublished: Option<u32>,
    pub changes: Vec<Change>,
}

/// The folder of one of the project's repositories. An empty `repo` means
/// the root.
pub(crate) fn cwd_of(store: &SharedStore, project_id: &str, repo: &str) -> Result<PathBuf, String> {
    let root = crate::projects::root_of(store, project_id)?;
    Ok(if repo.is_empty() {
        root
    } else {
        root.join(repo)
    })
}

pub(crate) fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let out = cmd.output().map_err(|e| format!("git introuvable : {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Finds every repository, nested ones included: a repository inside another is
/// a repository in its own right, and it's the one that owns its files.
fn discover(root: &Path, dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if dir.join(".git").exists() {
        out.push(dir.to_path_buf());
    }
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.filter_map(Result::ok) {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if SKIP.contains(&name.as_str()) || name.starts_with('.') {
            continue;
        }
        discover(root, &p, depth + 1, out);
    }
}

fn parse_changes(raw: &str) -> Vec<Change> {
    raw.lines()
        .filter(|l| l.len() > 3)
        .map(|l| {
            let (code, path) = l.split_at(2);
            Change {
                status: code.trim().to_string(),
                // Renames are written “old -> new”: we keep the target.
                path: path
                    .trim()
                    .rsplit(" -> ")
                    .next()
                    .unwrap_or("")
                    .trim_matches('"')
                    .to_string(),
            }
        })
        .filter(|c| !c.path.is_empty())
        .collect()
}

/// The last known state per project, to paint the panel straight away.
///
/// This isn't memory: it's the result of a derivation, kept just long enough to
/// do another. So it shows, but it is replaced the moment the real state
/// arrives — never kept for want of better.
fn repos_cache() -> &'static Mutex<HashMap<String, Vec<Repo>>> {
    static C: OnceLock<Mutex<HashMap<String, Vec<Repo>>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

/// The last known state, immediately. Empty if we've never looked.
#[tauri::command]
pub fn git_repos_cached(project_id: String) -> Vec<Repo> {
    held(&repos_cache())
        .get(&project_id)
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn scan_repos(root: &Path) -> Vec<Repo> {
    let mut dirs = Vec::new();
    discover(root, root, 0, &mut dirs);

    // Deepest first: that's the order used to attribute a file.
    dirs.sort_by_key(|d| std::cmp::Reverse(d.components().count()));

    dirs.into_iter()
        .filter_map(|dir| {
            let rel = dir
                .strip_prefix(root)
                .ok()?
                .to_string_lossy()
                .replace('\\', "/");
            let branch = git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])
                .unwrap_or_default()
                .trim()
                .to_string();
            let changes = parse_changes(
                &git(&dir, &["status", "--porcelain=v1", "--untracked-files=all"]).ok()?,
            );
            let count = |range: &str| {
                git(&dir, &["rev-list", "--count", range])
                    .ok()
                    .and_then(|s| s.trim().parse::<u32>().ok())
            };
            let ahead = count("@{upstream}..HEAD");
            let behind = count("HEAD..@{upstream}");
            // Only asked when there is no tracking: one more process per
            // repository otherwise, for an answer `ahead` already gives.
            let unpublished = match ahead {
                Some(_) => None,
                None => outgoing(&dir)
                    .filter(|o| !o.tracked)
                    .map(|o| commits_in(&dir, &o.log()).len() as u32)
                    .filter(|n| *n > 0),
            };

            Some(Repo {
                name: if rel.is_empty() {
                    root.file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| "racine".into())
                } else {
                    rel.clone()
                },
                path: rel,
                branch,
                ahead,
                behind,
                unpublished,
                changes,
            })
        })
        .collect()
}

/// The state of every repository in the project. Repositories with nothing to
/// report are kept — that's what lets us honestly say “nothing to commit”.
///
/// **`async` is mandatory.** A synchronous Tauri command runs on the main
/// thread: on a project with thirty repositories, this walk plus three
/// subprocesses per repository froze everything else — services, notes,
/// rendering.
#[tauri::command]
pub async fn git_repos(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Repo>, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    let repos = tauri::async_runtime::spawn_blocking(move || scan_repos(&root))
        .await
        .map_err(|e| format!("reading the repositories was interrupted: {e}"))?;

    held(&repos_cache())
        .insert(project_id, repos.clone());
    Ok(repos)
}

/// Commits into **one** repository. Paths are relative to that repository.
#[tauri::command]
pub async fn git_commit(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    message: String,
    paths: Vec<String>,
) -> Result<String, String> {
    if paths.is_empty() {
        return Err("nothing to commit".into());
    }
    let cwd = cwd_of(&store, &project_id, &repo)?;

    tauri::async_runtime::spawn_blocking(move || {
        let mut add: Vec<&str> = vec!["add", "--"];
        add.extend(paths.iter().map(String::as_str));
        git(&cwd, &add)?;

        // `--only`: we commit only what we've just added, even if the index
        // already held something else.
        let mut commit: Vec<&str> = vec!["commit", "--only", "-m", &message, "--"];
        commit.extend(paths.iter().map(String::as_str));
        git(&cwd, &commit)?;

        Ok(git(&cwd, &["rev-parse", "--short", "HEAD"])?
            .trim()
            .to_string())
    })
    .await
    .map_err(|e| format!("commit interrompu : {e}"))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub date: String,
    pub author: String,
    pub subject: String,
}

/// A repository's history. This is what makes a closure genuinely consultable:
/// a hash is useless if you can't reopen it.
#[tauri::command]
pub async fn git_log(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    limit: Option<u32>,
) -> Result<Vec<Commit>, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    let n = format!("-{}", limit.unwrap_or(40));

    tauri::async_runtime::spawn_blocking(move || {
        // An unlikely separator beats a format that needs careful parsing.
        let raw = git(
            &cwd,
            &["log", &n, "--date=short", "--format=%h\u{1f}%ad\u{1f}%an\u{1f}%s"],
        )?;

        Ok(raw
            .lines()
            .filter_map(|l| {
                let mut p = l.split('\u{1f}');
                Some(Commit {
                    hash: p.next()?.to_string(),
                    date: p.next()?.to_string(),
                    author: p.next()?.to_string(),
                    subject: p.next().unwrap_or("").to_string(),
                })
            })
            .collect())
    })
    .await
    .map_err(|e| format!("lecture de l'historique interrompue : {e}"))?
}

/// A commit's content: a summary of the files, then the diff.
/// Truncated — a huge diff helps nobody on screen, least of all an agent.
#[tauri::command]
pub async fn git_show(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    hash: String,
) -> Result<String, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;

    tauri::async_runtime::spawn_blocking(move || {
        let stat = git(
            &cwd,
            // `--` : `hash` vient de l'interface, et sans lui une valeur en
            // `--output=…` serait lue comme une option et ferait écrire git.
            &["show", "--stat", "--format=%s%n%n%an · %ad%n", "--date=short", &hash, "--"],
        )?;
        let patch = git(&cwd, &["show", "--format=", "--unified=3", &hash, "--"])?;

        const MAX: usize = 24_000;
        let patch = if patch.len() > MAX {
            // On recule jusqu'à une frontière de caractère : `MAX` compte des
            // octets, et couper un accent ou un emoji en deux fait paniquer la
            // tranche — un diff contenant du texte français suffisait.
            let mut cut = MAX;
            while cut > 0 && !patch.is_char_boundary(cut) {
                cut -= 1;
            }
            format!(
                "{}\n\n[…diff tronqué, {} caractères de plus]",
                &patch[..cut],
                patch.len() - cut
            )
        } else {
            patch
        };

        Ok(format!("{stat}\n{patch}"))
    })
    .await
    .map_err(|e| format!("lecture du commit interrompue : {e}"))?
}

/// The size of what's going out. **Counted here, never written by the model** —
/// a summary announcing “a hundred commits” for seventy-four was enough to
/// settle it: a number doesn't come out of an agent.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub commits: usize,
    pub files: usize,
    pub insertions: usize,
    pub deletions: usize,
}

/// One subject of the release, and the commits belonging to it. The count is
/// derived from `hashes`: the model groups, it doesn't count.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chantier {
    pub label: String,
    pub detail: String,
    pub hashes: Vec<String>,
}

/// What the agent returns, before approval. Every field is optional: a partial
/// answer beats an empty screen.
#[derive(Debug, Default, Deserialize)]
struct Draft {
    #[serde(default)]
    headline: String,
    #[serde(default)]
    chantiers: Vec<DraftChantier>,
}

#[derive(Debug, Deserialize)]
struct DraftChantier {
    #[serde(default)]
    label: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    hashes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub added: usize,
    pub deleted: usize,
    pub binary: bool,
    /// How many commits touched this file. It's the relation read backwards —
    /// and the only number that says where the work was *picked up again*.
    pub commits: usize,
}

/// The facts. Free, instant, always true.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// The exact commit that will leave, full hash. The push sends **this
    /// one**, not whatever `HEAD` has become in the meantime: an agent that
    /// commits while you read would otherwise slip its work into a release
    /// nobody saw.
    pub head: String,
    /// Where it goes: `origin/master`. Empty when there is nowhere to go.
    pub target: String,
    /// A first push: the branch doesn't exist on the remote yet.
    pub fresh: bool,
    pub commits: Vec<Commit>,
    pub files: Vec<FileChange>,
    pub tally: Tally,
    /// hash → paths touched.
    ///
    /// It's **a relation, not a display**: it answers “which files for this
    /// commit” just as well as “which commits for this file” or “for this piece
    /// of work”. The three questions are the same one read three ways, so we
    /// compute it once.
    pub touches: HashMap<String, Vec<String>>,
    /// What a machine can see without a model: a key in the diff, an `.env`,
    /// a conflict marker. Instant and always true, so it is shown first — see
    /// `review::checks`.
    pub checks: Vec<crate::review::Finding>,
}

/// What the agent says about it. Generated, so kept separate: it arrives after,
/// it can be missing, and the screen must stay usable without it.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub headline: String,
    pub chantiers: Vec<Chantier>,
    /// Non-empty if the analysis didn't succeed. We say so, we don't pretend.
    pub error: String,
}

/// Same set of commits, same grouping: we don't do it twice.
///
/// **The key is the content** — repository plus the exact list of pending
/// hashes — so there is no invalidation to write. One more commit, a push done,
/// and the key changes on its own. An entry can't lie.
fn analysis_cache() -> &'static Mutex<HashMap<String, Analysis>> {
    static C: OnceLock<Mutex<HashMap<String, Analysis>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

const PUSH_PROMPT: &str = r#"Voici ce qui est sur le point d'être publié sur le dépôt distant.

Réponds UNIQUEMENT par un objet JSON, sans texte autour et sans balises de code, de cette forme :

{
  "headline": "une seule phrase en français, 12 mots maximum, ce qu'on dirait à voix haute",
  "chantiers": [
    { "label": "deux ou trois mots", "detail": "quelques mots en minuscules, jamais une phrase", "hashes": ["a1b2c3d"] }
  ]
}

Règles :
- chaque commit appartient à exactement un chantier ; n'invente aucun hash et n'en oublie aucun ;
- trois à six chantiers, du plus gros au plus petit ; regroupe par sujet traité, jamais par type de commit ;
- n'écris aucun nombre nulle part : ni commits, ni fichiers, ni lignes. Ils sont comptés ailleurs.

N'invente rien."#;

/// `--numstat`: `added<TAB>removed<TAB>path`, `-` for binary.
/// We read the machine format rather than `--stat`, which is a display format —
/// hand-aligned, truncated, and translated into git's language.
pub(crate) fn parse_numstat(raw: &str) -> Vec<FileChange> {
    raw.lines()
        .filter_map(|line| {
            let mut p = line.split('\t');
            let add = p.next()?;
            let del = p.next()?;
            let path = p.next()?.trim();
            (!path.is_empty()).then(|| FileChange {
                path: path.trim_matches('"').to_string(),
                added: add.parse().unwrap_or(0),
                deleted: del.parse().unwrap_or(0),
                binary: add == "-",
                // Filled in just after, from the relation.
                commits: 0,
            })
        })
        .collect()
}

/// `git log --numstat` with a separator before each commit: the whole relation
/// in one command, rather than one `git show` per commit.
fn parse_touches(raw: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    let mut current: Option<String> = None;

    for line in raw.lines() {
        if let Some(hash) = line.strip_prefix('\u{1e}') {
            let hash = hash.trim().to_string();
            out.entry(hash.clone()).or_default();
            current = Some(hash);
            continue;
        }
        let Some(h) = current.as_ref() else { continue };
        let mut p = line.split('\t');
        // We skip the two counters: only the path interests us here.
        let (Some(_), Some(_), Some(path)) = (p.next(), p.next(), p.next()) else {
            continue;
        };
        let path = path.trim().trim_matches('"');
        if !path.is_empty() {
            out.entry(h.clone()).or_default().push(path.to_string());
        }
    }
    out
}

fn tally(files: &[FileChange], commits: usize) -> Tally {
    Tally {
        commits,
        files: files.len(),
        insertions: files.iter().map(|f| f.added).sum(),
        deletions: files.iter().map(|f| f.deleted).sum(),
    }
}

/// The commits in a range. `@{upstream}..HEAD` is what we have and they don't,
/// `HEAD..@{upstream}` the reverse — the same reading, in the two directions
/// that matter. A slice and not a string: a branch never pushed is read as
/// `HEAD --not --remotes`, which is three arguments.
pub(crate) fn commits_in<S: AsRef<str>>(cwd: &Path, range: &[S]) -> Vec<Commit> {
    let mut args: Vec<&str> = vec!["log"];
    args.extend(range.iter().map(AsRef::as_ref));
    args.extend(["--date=short", "--format=%h\u{1f}%ad\u{1f}%an\u{1f}%s"]);
    git(cwd, &args)
    .unwrap_or_default()
    .lines()
    .filter_map(|l| {
        let mut p = l.split('\u{1f}');
        Some(Commit {
            hash: p.next()?.to_string(),
            date: p.next()?.to_string(),
            author: p.next()?.to_string(),
            subject: p.next().unwrap_or("").to_string(),
        })
    })
    .collect()
}

/// A model sometimes fences its answer despite the instruction. We take the
/// largest plausible object rather than fail on one brace too many.
pub(crate) fn extract_json(raw: &str) -> Option<&str> {
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    (end > start).then(|| &raw[start..=end])
}

/// What will go out on the next push. **Instant**: git only.
///
/// Control-tower spirit: nothing takes off without someone having seen what it
/// is. And what you see first depends on no model — the screen is complete and
/// decidable even if the analysis never comes back.
#[tauri::command]
pub async fn git_pending(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<Pending, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || pending_of(&cwd))
        .await
        .map_err(|e| format!("lecture de ce qui va partir interrompue : {e}"))?
}

/// Where a push would go, and what it would carry.
///
/// **Read from git's configuration, never assumed.** The local branch may track
/// a remote branch of another name, and a branch that was never pushed has no
/// tracking at all — it still has somewhere to go, and commits to carry.
pub(crate) struct Outgoing {
    pub remote: String,
    /// The branch on the remote side, without `refs/heads/`.
    pub branch: String,
    /// The full hash of `HEAD` at the moment of reading.
    pub head: String,
    /// What the diff is read against: the merge base with the tracked branch,
    /// so that commits the remote has and we don't never show up reversed.
    pub base: String,
    /// `false` for a first push.
    pub tracked: bool,
}

/// Git's empty tree: what a first push is compared against when the remote
/// has nothing in common with us.
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

impl Outgoing {
    /// The commits leaving, as `git log` arguments. Anchored on `head` and not
    /// on `HEAD`: a commit arriving between two reads must not join the list.
    pub fn log(&self) -> Vec<String> {
        if self.tracked {
            vec![format!("@{{upstream}}..{}", self.head)]
        } else {
            // What no remote has: for a new branch, that's exactly its work.
            vec![self.head.clone(), "--not".into(), "--remotes".into()]
        }
    }

    /// `origin/master`, as people say it.
    pub fn target(&self) -> String {
        format!("{}/{}", self.remote, self.branch)
    }
}

/// `None` when there is nowhere to push: a detached `HEAD`, or no remote.
pub(crate) fn outgoing(cwd: &Path) -> Option<Outgoing> {
    let local = git(cwd, &["symbolic-ref", "--short", "-q", "HEAD"])
        .ok()?
        .trim()
        .to_string();
    if local.is_empty() {
        return None;
    }
    let head = git(cwd, &["rev-parse", "HEAD"]).ok()?.trim().to_string();
    let cfg = |key: &str| {
        git(cwd, &["config", "--get", key])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };

    // Tracked, and the tracked branch still exists: the ordinary case. A remote
    // `.` is a local tracking — nothing goes out over the network that way.
    if let (Some(remote), Some(merge)) = (
        cfg(&format!("branch.{local}.remote")).filter(|r| r != "."),
        cfg(&format!("branch.{local}.merge")),
    ) {
        if let Ok(base) = git(cwd, &["merge-base", "@{upstream}", "HEAD"]) {
            return Some(Outgoing {
                remote,
                branch: merge.trim_start_matches("refs/heads/").to_string(),
                head,
                base: base.trim().to_string(),
                tracked: true,
            });
        }
    }

    // Never pushed — or its remote branch is gone. It goes where git would
    // send it: the configured push remote, else `origin`, else the only one.
    let listed = git(cwd, &["remote"]).ok()?;
    let remotes: Vec<&str> = listed.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let remote = cfg(&format!("branch.{local}.pushRemote"))
        .or_else(|| cfg("remote.pushDefault"))
        .filter(|r| remotes.contains(&r.as_str()))
        .or_else(|| {
            remotes
                .iter()
                .find(|r| **r == "origin")
                .or(remotes.first())
                .map(|r| r.to_string())
        })?;
    // The boundary of “what no remote has” is the commit it starts from.
    let base = git(cwd, &["rev-list", "--boundary", "HEAD", "--not", "--remotes"])
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix('-'))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| EMPTY_TREE.to_string());
    Some(Outgoing {
        remote,
        branch: local,
        head,
        base,
        tracked: false,
    })
}

pub(crate) fn pending_of(cwd: &Path) -> Result<Pending, String> {
    let Some(out) = outgoing(cwd) else {
        return Err(
            "rien où pousser : pas de branche courante, ou pas de dépôt distant".into(),
        );
    };
    let log = out.log();
    let commits = commits_in(cwd, &log);
    if commits.is_empty() {
        return Ok(Pending {
            head: out.head.clone(),
            target: out.target(),
            fresh: !out.tracked,
            commits,
            files: Vec::new(),
            tally: Tally::default(),
            touches: HashMap::new(),
            checks: Vec::new(),
        });
    }

    // `--no-renames` in both commands: without it git sometimes writes a rename
    // as `a/{b => c}/d` and the paths stop matching from one command to the
    // other — the relation would join nothing. A rename therefore shows as a
    // deletion plus an addition, which is true and joinable.
    let mut files = parse_numstat(
        &git(
            &cwd,
            &["diff", "--numstat", "--no-renames", &out.base, &out.head],
        )
        .unwrap_or_default(),
    );
    let mut args: Vec<&str> = vec!["log"];
    args.extend(log.iter().map(String::as_str));
    args.extend(["--numstat", "--no-renames", "--format=\u{1e}%h"]);
    let touches = parse_touches(&git(&cwd, &args).unwrap_or_default());
    // The relation read backwards: how many commits per file.
    let mut per_file: HashMap<&str, usize> = HashMap::new();
    for paths in touches.values() {
        for p in paths {
            *per_file.entry(p.as_str()).or_default() += 1;
        }
    }
    for f in &mut files {
        f.commits = per_file.get(f.path.as_str()).copied().unwrap_or(0);
    }

    // Biggest first: the head of the list says where the mass is. Alphabetical
    // order would put `.claude/` and `CLAUDE.md` on top, that is, the noise
    // before the work.
    files.sort_by_key(|f| std::cmp::Reverse(f.added + f.deleted));

    let tally = tally(&files, commits.len());
    let checks = crate::review::checks(cwd, &out, &files);
    Ok(Pending {
        head: out.head.clone(),
        target: out.target(),
        fresh: !out.tracked,
        commits,
        files,
        tally,
        touches,
        checks,
    })
}

/// What the agent says about the release. **Separate from the rest and slow**:
/// it arrives after, and the modal doesn't wait for it.
///
/// The agent doesn't return prose but **fields** — a grouping by subject and
/// points to watch. It has authority over nothing: the numbers come from git,
/// the hashes are revalidated against the real list, and its grouping is only
/// an index of commits you can unfold.
#[tauri::command]
pub async fn git_pending_analysis(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<Analysis, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    let cwd_str = cwd.to_string_lossy().to_string();

    let Some(out) = outgoing(&cwd) else {
        return Ok(Analysis::default());
    };
    let commits = commits_in(&cwd, &out.log());
    if commits.is_empty() {
        return Ok(Analysis::default());
    }

    let key = format!(
        "{}|{}",
        cwd.display(),
        commits
            .iter()
            .map(|c| c.hash.as_str())
            .collect::<Vec<_>>()
            .join(",")
    );
    if let Some(hit) = held(&analysis_cache()).get(&key) {
        return Ok(hit.clone());
    }

    let subjects = commits
        .iter()
        .map(|c| format!("- {} {}", c.hash, c.subject))
        .collect::<Vec<_>>()
        .join("\n");
    let stat = git(&cwd, &["diff", "--stat", &out.base, &out.head]).unwrap_or_default();
    let prompt = format!(
        "{PUSH_PROMPT}\n\nCommits :\n{subjects}\n\nFichiers touchés :\n{}",
        stat.chars().take(6000).collect::<String>()
    );

    // Grouping seventy commits by subject asks more than summarising: Haiku let
    // whole swathes through. The timeout can be generous now that nobody waits
    // for it to decide.
    let handle = app.clone();
    let raw_draft = tauri::async_runtime::spawn_blocking(move || {
        crate::agent::oneshot(
            &handle,
            &cwd_str,
            "commits",
            &prompt,
            Some("sonnet"),
            std::time::Duration::from_secs(180),
        )
    })
    .await
    .map_err(|e| format!("analyse interrompue : {e}"))?;

    let raw_draft = match raw_draft {
        Ok(s) => s,
        Err(e) => {
            return Ok(Analysis {
                error: e,
                ..Default::default()
            })
        }
    };

    let Some(draft) = extract_json(&raw_draft).and_then(|j| serde_json::from_str::<Draft>(j).ok())
    else {
        // We say so instead of degrading silently: a screen showing a single
        // “Content” group looks like a result, when it's a failure.
        return Ok(Analysis {
            error: format!(
                "unreadable answer ({} characters)",
                raw_draft.trim().chars().count()
            ),
            ..Default::default()
        });
    };

    // The grouping must neither invent nor lose: an unknown hash is dropped, an
    // unclaimed commit falls into a last group. So the sum of the pieces always
    // equals the number of commits shown at the top.
    let known: Vec<&str> = commits.iter().map(|c| c.hash.as_str()).collect();
    let mut seen: Vec<String> = Vec::new();
    let mut chantiers: Vec<Chantier> = Vec::new();

    for c in draft.chantiers {
        let mut hashes = Vec::new();
        for h in c.hashes {
            if known.contains(&h.as_str()) && !seen.contains(&h) {
                seen.push(h.clone());
                hashes.push(h);
            }
        }
        if hashes.is_empty() || c.label.trim().is_empty() {
            continue;
        }
        chantiers.push(Chantier {
            label: c.label.trim().to_string(),
            detail: c.detail.trim().to_string(),
            hashes,
        });
    }

    let rest: Vec<String> = commits
        .iter()
        .map(|c| c.hash.clone())
        .filter(|h| !seen.contains(h))
        .collect();
    if !rest.is_empty() {
        chantiers.push(Chantier {
            label: if chantiers.is_empty() { "Contenu" } else { "Autres" }.into(),
            detail: String::new(),
            hashes: rest,
        });
    }

    let analysis = Analysis {
        headline: draft.headline.trim().to_string(),
        chantiers,
        error: String::new(),
    };

    // Only successes are remembered: a failure must stay retryable.
    {
        let mut c = held(&analysis_cache());
        // A crude guard rail — we keep a few releases, not a journal.
        if c.len() > 32 {
            c.clear();
        }
        c.insert(key, analysis.clone());
    }

    Ok(analysis)
}

/// Asks the remotes what they have. **A gesture, never a tick of a clock.**
///
/// Everything else the panel shows is free and local: a `git status` costs
/// nothing and can be redone every two seconds. This one talks over the
/// network, so it is asked for and not scheduled — the same rule the plan
/// gauge follows (§9). A repository with no remote is skipped in silence, and
/// one whose remote is unreachable doesn't stop the others: what comes back is
/// the state of everything we could reach.
///
/// **`async` is mandatory.** One network round trip per repository, on a
/// project that can hold thirty.
#[tauri::command]
pub async fn git_fetch(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Repo>, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    let repos = tauri::async_runtime::spawn_blocking(move || {
        let mut dirs = Vec::new();
        discover(&root, &root, 0, &mut dirs);
        for dir in &dirs {
            // `--prune`: a branch deleted on the remote leaves a tracking ref
            // that would keep answering for a branch nobody has any more.
            let _ = git(dir, &["fetch", "--prune"]);
        }
        scan_repos(&root)
    })
    .await
    .map_err(|e| format!("fetching was interrupted: {e}"))?;

    held(&repos_cache())
        .insert(project_id, repos.clone());
    Ok(repos)
}

/// What is about to land, before it lands.
///
/// The mirror of `git_pending`, and deliberately poorer: no agent analysis, no
/// grouping by subject. What you want to know before a push is *what am I
/// publishing*; before a pull it is *what is about to change under me*, and the
/// answer to that is a list of commits and a list of files.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Incoming {
    pub commits: Vec<Commit>,
    pub files: Vec<FileChange>,
}

/// **`async` is mandatory.** Reads only local refs — no network — but it runs
/// two `git log` on a range that can hold hundreds of commits.
#[tauri::command]
pub async fn git_incoming(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<Incoming, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || {
        let commits = commits_in(&cwd, &["HEAD..@{upstream}"]);
        if commits.is_empty() {
            return Incoming::default();
        }
        let mut files = parse_numstat(
            &git(
                &cwd,
                &["diff", "--numstat", "--no-renames", "HEAD..@{upstream}"],
            )
            .unwrap_or_default(),
        );
        // Biggest first, same as the release screen: the head of the list says
        // where the mass is.
        files.sort_by_key(|f| std::cmp::Reverse(f.added + f.deleted));
        Incoming { commits, files }
    })
    .await
    .map_err(|e| format!("reading what is incoming was interrupted: {e}"))
}

/// Brings the remote's commits in — **fast-forward only**.
///
/// `--ff-only` is the whole design, not a precaution. A `git pull` that finds
/// the branches diverged writes a merge commit on its own; here that would be
/// the machine settling something on the human's behalf, in the history, with
/// no one having seen it (§1). So a diverged branch is refused and said, and
/// what to do about it stays a decision.
///
/// The other refusal comes from git itself: local changes in the way. We don't
/// pre-empt it — git's message names the files, which is more than we could —
/// but the screen shows the count beforehand, so it isn't a surprise.
#[tauri::command]
pub async fn git_pull(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<String, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || {
        git(&cwd, &["pull", "--ff-only"]).map(|s| s.trim().to_string())
    })
    .await
    .map_err(|e| format!("pulling was interrupted: {e}"))?
}

/// How a push ended. **A refusal is an outcome, not an error**: the screen
/// answers each one differently — a remote that moved calls for a pull, a
/// `HEAD` that moved calls for a second look.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pushed {
    /// `pushed`, `moved` (new commits since the screen read them), `behind`
    /// (the remote has commits we don't), `failed` (anything else — a hook, a
    /// protected branch, the network).
    pub status: &'static str,
    /// Git's own words when it refused: they name the cause better than we could.
    pub message: String,
    pub target: String,
    /// Short hashes of what left.
    pub hashes: Vec<String>,
}

/// Pushes a repository. An explicit, separate gesture: a commit can be caught
/// back, a release can't.
///
/// **It pushes `head`, the commit that was shown**, as an explicit refspec —
/// never “whatever the branch points to now”. If the branch moved in between,
/// nothing leaves and the screen reads again. Never forced.
///
/// What git writes while it works goes out as `git://push-progress`, line by
/// line: the screen closes at the click, and the panel that shows the push in
/// progress is the one place that can say where it is.
#[tauri::command]
pub async fn git_push(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    head: String,
) -> Result<Pushed, String> {
    use tauri::Emitter;
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || {
        push_seen(&cwd, &head, &|line| {
            let _ = app.emit(
                "git://push-progress",
                serde_json::json!({ "projectId": project_id, "repo": repo, "line": line }),
            );
        })
    })
    .await
    .map_err(|e| format!("push interrompu : {e}"))?
}

/// Past this, a push is stuck rather than slow: a login window nobody sees,
/// a network that no longer answers. It used to wait forever.
const PUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// When the repository runs a `pre-push` hook, the push waits for it: lint and
/// typecheck of a monorepo take minutes, more on a loaded machine. Three
/// minutes cut a push that was only checking itself (V3, turbo).
const PUSH_HOOK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);

/// How many of git's last lines an expired push hands back.
const PUSH_TAIL: usize = 10;

/// The `pre-push` hook git will run, if there is one. `--git-path` follows
/// `core.hooksPath` — husky's `.husky/_` included.
fn pre_push_hook(cwd: &Path) -> Option<std::path::PathBuf> {
    let p = git(cwd, &["rev-parse", "--git-path", "hooks/pre-push"]).ok()?;
    let p = cwd.join(p.trim());
    p.is_file().then_some(p)
}

/// Stops git **and what it launched**. Killing git alone left the hook's lint
/// and typecheck running on Windows, loading a machine that was already
/// too loaded to finish them.
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .status();
    }
    let _ = child.kill();
}

/// Why a push was stopped, in words the human and the agent can act on.
fn push_expired(limit: std::time::Duration, hook: bool, said: &[String]) -> String {
    let secs = limit.as_secs();
    let who = if hook {
        format!("git n'a pas fini en {secs} s — arrêté. Ce dépôt lance un hook pre-push avant d'envoyer (lint, vérifications…) : c'est lui qui tournait, rien n'est parti.")
    } else {
        format!("git n'a pas fini en {secs} s — arrêté, rien n'est parti. Sans hook pre-push, c'est le réseau ou une demande d'identifiants que personne ne voit.")
    };
    if said.is_empty() {
        return format!("{who}\nIl n'a rien écrit pendant ces {secs} s.");
    }
    let tail = &said[said.len().saturating_sub(PUSH_TAIL)..];
    format!("{who}\nSes dernières lignes :\n{}", tail.join("\n"))
}

/// `git push`, with its progress read as it comes and a time limit.
///
/// `--progress` because git only writes it to a terminal otherwise; and it
/// rewrites its line with `\r`, so both separators end a line. Git asking for
/// a password on a terminal that doesn't exist fails at once instead of
/// waiting (`GIT_TERMINAL_PROMPT=0`).
fn push_streamed(cwd: &Path, args: &[&str], on_line: &dyn Fn(&str)) -> Result<String, String> {
    use std::io::Read;
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let hook = pre_push_hook(cwd).is_some();
    let limit = if hook { PUSH_HOOK_TIMEOUT } else { PUSH_TIMEOUT };
    let mut child = cmd.spawn().map_err(|e| format!("git introuvable : {e}"))?;

    let mut stderr = child.stderr.take().ok_or("git sans sortie d'erreur")?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 1024];
        let mut line = Vec::new();
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
            for &b in &buf[..n] {
                if b == b'\n' || b == b'\r' {
                    if !line.is_empty() {
                        let _ = tx.send(String::from_utf8_lossy(&line).to_string());
                        line.clear();
                    }
                } else {
                    line.push(b);
                }
            }
        }
        if !line.is_empty() {
            let _ = tx.send(String::from_utf8_lossy(&line).to_string());
        }
    });

    let started = std::time::Instant::now();
    let mut said: Vec<String> = Vec::new();
    let status = loop {
        while let Ok(l) = rx.try_recv() {
            on_line(&l);
            said.push(l);
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if started.elapsed() > limit => {
                kill_tree(&mut child);
                let _ = child.wait();
                return Err(push_expired(limit, hook, &said));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(100)),
            Err(e) => return Err(format!("push interrompu : {e}")),
        }
    };
    // What the reader had left when git exited.
    for l in rx.iter() {
        on_line(&l);
        said.push(l);
    }
    let text = said.join("\n");
    if status.success() {
        Ok(text)
    } else {
        Err(text.trim().to_string())
    }
}

/// The repository an agent means when it asks to push.
///
/// Named, it must exist and have something to push. Not named, it's the only
/// one with something to push — and if there are several we ask rather than
/// guess: pushing the wrong repository is not caught back.
pub(crate) fn push_candidate(root: &Path, wanted: Option<&str>) -> Result<Repo, String> {
    let repos = scan_repos(root);
    let waiting = |r: &Repo| r.ahead.unwrap_or(0) > 0 || r.unpublished.unwrap_or(0) > 0;
    let names = |rs: &[&Repo]| {
        rs.iter()
            .map(|r| if r.path.is_empty() { "« . »".to_string() } else { format!("« {} »", r.path) })
            .collect::<Vec<_>>()
            .join(", ")
    };

    if let Some(w) = wanted {
        let w = w.trim().replace('\\', "/");
        let w = w.trim_matches('/');
        let w = if w == "." { "" } else { w };
        let repo = repos
            .into_iter()
            .find(|r| r.path == w)
            .ok_or_else(|| format!("aucun dépôt git à « {w} » dans ce projet"))?;
        if !waiting(&repo) {
            return Err(format!(
                "rien à pousser dans « {} » : tous ses commits sont déjà sur le dépôt distant{}",
                repo.name,
                if repo.changes.is_empty() { "" } else { " (il a des changements non commités)" }
            ));
        }
        return Ok(repo);
    }

    let candidates: Vec<&Repo> = repos.iter().filter(|r| waiting(r)).collect();
    match candidates.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err("rien à pousser : aucun dépôt du projet n'a de commit en avance sur son dépôt distant".into()),
        many => Err(format!(
            "plusieurs dépôts ont des commits à pousser — précise `repo` parmi : {}",
            names(many)
        )),
    }
}

pub(crate) fn push_seen(cwd: &Path, head: &str, on_line: &dyn Fn(&str)) -> Result<Pushed, String> {
    let out = outgoing(cwd)
        .ok_or("rien où pousser : pas de branche courante, ou pas de dépôt distant")?;
    let outcome = |status, message: String, hashes| Pushed {
        status,
        message,
        target: out.target(),
        hashes,
    };
    if out.head != head {
        return Ok(outcome("moved", String::new(), Vec::new()));
    }
    let hashes: Vec<String> = commits_in(cwd, &out.log())
        .into_iter()
        .map(|c| c.hash)
        .collect();

    let refspec = format!("{}:refs/heads/{}", out.head, out.branch);
    match push_streamed(cwd, &["push", "--progress", &out.remote, &refspec], on_line) {
        Ok(_) => {
            // A first push leaves the branch tracking what it just created, as
            // `push -u` would. If git refuses, the push still happened.
            if !out.tracked {
                let _ = git(
                    cwd,
                    &["branch", &format!("--set-upstream-to={}", out.target())],
                );
            }
            Ok(outcome("pushed", String::new(), hashes))
        }
        Err(e) => {
            // `[remote rejected]` is a hook or a protection on the remote side:
            // pulling wouldn't help, so it isn't “behind”.
            let behind = !e.contains("remote rejected")
                && (e.contains("non-fast-forward") || e.contains("fetch first"));
            Ok(outcome(if behind { "behind" } else { "failed" }, e, Vec::new()))
        }
    }
}

/// Where one repository stood, at one instant.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mark {
    pub repo: String,
    pub head: String,
    /// The tracked branch, `origin/master`. `None` when there is none.
    pub upstream: Option<String>,
    pub up: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marks {
    /// Seconds since the epoch, when the marks were taken.
    pub at: i64,
    pub repos: Vec<Mark>,
}

/// What an agent's command did to the history. See `git_moves`.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Move {
    #[serde(rename_all = "camelCase")]
    Commit {
        repo: String,
        hash: String,
        subject: String,
        files: u32,
    },
    #[serde(rename_all = "camelCase")]
    Push {
        repo: String,
        upstream: String,
        hashes: Vec<String>,
    },
}

/// A commit older than the marks by more than this was not made by the command
/// we are watching. Room for a clock that ticks over between two processes.
const SLACK: i64 = 5;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn mark(root: &Path, dir: &Path) -> Option<Mark> {
    let repo = dir
        .strip_prefix(root)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");
    // A repository with no commit yet has no HEAD: nothing to compare.
    let head = git(dir, &["rev-parse", "HEAD"]).ok()?.trim().to_string();
    // One process for both: the hash, then the name. Fails without tracking.
    let tracked = git(dir, &["rev-parse", "@{upstream}", "--abbrev-ref", "@{upstream}"])
        .ok()
        .map(|s| s.lines().map(str::to_string).collect::<Vec<_>>());
    let (up, upstream) = match tracked.as_deref() {
        Some([up, name, ..]) => (Some(up.clone()), Some(name.clone())),
        _ => (None, None),
    };
    Some(Mark { repo, head, upstream, up })
}

fn marks(root: &Path, project_id: &str) -> Marks {
    // The repositories we already know, rather than a walk of the disk before
    // every command the agent runs.
    let known: Vec<PathBuf> = held(&repos_cache())
        .get(project_id)
        .map(|rs| rs.iter().map(|r| root.join(&r.path)).collect())
        .unwrap_or_default();
    let dirs = if known.is_empty() {
        let mut d = Vec::new();
        discover(root, root, 0, &mut d);
        d
    } else {
        known
    };
    Marks {
        at: now(),
        repos: dirs.iter().filter_map(|d| mark(root, d)).collect(),
    }
}

/// Where every repository of the project stands, before an agent's command.
///
/// **We look at git, not at the command.** `git add -A && git commit -F -`,
/// PowerShell or bash, a message in a heredoc: reading the command means
/// parsing all of that. The history says what happened in two refs.
#[tauri::command]
pub async fn git_mark(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Marks, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || marks(&root, &project_id))
        .await
        .map_err(|e| format!("reading the repositories was interrupted: {e}"))
}

/// The commits made, and the pushes done, since `before`.
///
/// **A commit is new when it was written after the marks.** HEAD moving is not
/// enough: a pull or a checkout moves it too, onto commits someone wrote
/// earlier. The committer date tells them apart — a rebase rewrites it, and a
/// rebased commit is indeed a new one.
///
/// **A push is the tracked branch catching up with ours.** A fetch moves the
/// same ref, onto commits we never had; a push moves it onto commits we had, or
/// had just written. So: the new tip is in our history, and nothing it brings
/// is older than the marks unless it was already ours.
#[tauri::command]
pub async fn git_moves(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    before: Marks,
) -> Result<Vec<Move>, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || moves(&root, &before))
        .await
        .map_err(|e| format!("reading the history was interrupted: {e}"))
}

fn moves(root: &Path, before: &Marks) -> Vec<Move> {
    let since = before.at - SLACK;
    let mut out = Vec::new();
    for b in &before.repos {
        let dir = root.join(&b.repo);
        let Some(a) = mark(root, &dir) else { continue };

        if a.head != b.head {
            let range = format!("{}..{}", b.head, a.head);
            let raw = git(
                &dir,
                &["log", "--reverse", "-n", "20", "--format=%H\u{1f}%ct\u{1f}%s", &range],
            )
            .unwrap_or_default();
            for l in raw.lines() {
                let mut p = l.split('\u{1f}');
                let (Some(hash), Some(ct), subject) = (p.next(), p.next(), p.next()) else {
                    continue;
                };
                if ct.parse::<i64>().unwrap_or(0) < since {
                    continue;
                }
                let files = git(
                    &dir,
                    &["diff-tree", "--no-commit-id", "--name-only", "-r", hash],
                )
                .map(|s| s.lines().filter(|l| !l.is_empty()).count() as u32)
                .unwrap_or(0);
                out.push(Move::Commit {
                    repo: b.repo.clone(),
                    hash: hash.to_string(),
                    subject: subject.unwrap_or("").to_string(),
                    files,
                });
            }
        }

        let (Some(up), Some(upstream)) = (&a.up, &a.upstream) else { continue };
        if b.up.as_ref() == Some(up) {
            continue;
        }
        // The tip they now have is one we had.
        if git(&dir, &["merge-base", "--is-ancestor", up, &a.head]).is_err() {
            continue;
        }
        // What it brought: since the old tip, or — a first push — whatever
        // no other remote branch had.
        let excluded = format!("--exclude={upstream}");
        let mut sent: Vec<&str> = vec!["log", "-n", "50", "--format=%H\u{1f}%ct", up];
        let not = b.up.as_ref().map(|u| format!("^{u}"));
        match &not {
            Some(n) => sent.push(n),
            None => sent.extend(["--not", &excluded, "--remotes"]),
        }
        let raw = git(&dir, &sent).unwrap_or_default();
        let mut hashes = Vec::new();
        let mut foreign = false;
        for l in raw.lines() {
            let mut p = l.split('\u{1f}');
            let (Some(hash), Some(ct)) = (p.next(), p.next()) else { continue };
            let ours = git(&dir, &["merge-base", "--is-ancestor", hash, &b.head]).is_ok();
            if !ours && ct.parse::<i64>().unwrap_or(0) < since {
                foreign = true;
                break;
            }
            hashes.push(hash.to_string());
        }
        if foreign || hashes.is_empty() {
            continue;
        }
        out.push(Move::Push {
            repo: b.repo.clone(),
            upstream: upstream.clone(),
            hashes,
        });
    }
    out
}

/// Which of these commits the tracked branch already has.
#[tauri::command]
pub async fn git_pushed(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    hashes: Vec<String>,
) -> Result<Vec<bool>, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || {
        hashes
            .iter()
            .map(|h| {
                git(&cwd, &["merge-base", "--is-ancestor", h, "@{upstream}"]).is_ok()
            })
            .collect()
    })
    .await
    .map_err(|e| format!("reading the history was interrupted: {e}"))
}

#[cfg(test)]
mod moves_tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) {
        git(dir, args).unwrap_or_else(|e| panic!("git {args:?}: {e}"));
    }

    fn kinds(m: &[Move]) -> Vec<&'static str> {
        m.iter()
            .map(|m| match m {
                Move::Commit { .. } => "commit",
                Move::Push { .. } => "push",
            })
            .collect()
    }

    #[test]
    fn commit_then_push_then_pull() {
        let tmp = std::env::temp_dir().join(format!("bv-moves-{}", now()));
        let remote = tmp.join("remote.git");
        let a = tmp.join("a");
        let b = tmp.join("b");
        std::fs::create_dir_all(&tmp).unwrap();
        run(&tmp, &["init", "--bare", "-b", "main", remote.to_str().unwrap()]);
        for d in [&a, &b] {
            run(&tmp, &["clone", remote.to_str().unwrap(), d.to_str().unwrap()]);
            run(d, &["config", "user.email", "t@t"]);
            run(d, &["config", "user.name", "t"]);
            run(d, &["checkout", "-b", "main"]);
        }
        let commit = |d: &Path, f: &str| {
            std::fs::write(d.join(f), f).unwrap();
            run(d, &["add", "-A"]);
            run(d, &["commit", "-m", f]);
        };
        commit(&a, "one");
        run(&a, &["push", "-u", "origin", "main"]);

        // A commit: seen, not a push.
        let before = marks(&a, "none");
        commit(&a, "two");
        let m = moves(&a, &before);
        assert_eq!(kinds(&m), ["commit"]);

        // Commit and push in one command.
        let before = marks(&a, "none");
        commit(&a, "three");
        run(&a, &["push"]);
        let m = moves(&a, &before);
        assert_eq!(kinds(&m), ["commit", "push"]);
        let Move::Push { hashes, .. } = &m[1] else { unreachable!() };
        // « two » partait avec : il n'avait pas été poussé.
        assert_eq!(hashes.len(), 2);

        // Someone else's commits, pulled: neither.
        run(&b, &["pull", "origin", "main"]);
        run(&b, &["branch", "-u", "origin/main"]);
        commit(&a, "four");
        run(&a, &["push"]);
        let mut before = marks(&b, "none");
        before.at += 60;
        run(&b, &["pull", "--ff-only"]);
        assert!(moves(&b, &before).is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
mod push_tests {
    use super::*;

    /// A `pre-push` hook is found where git looks, `core.hooksPath` included.
    #[test]
    fn voit_le_hook_pre_push() {
        let d = std::env::temp_dir().join(format!("bv-hook-{}", now()));
        std::fs::create_dir_all(&d).unwrap();
        run(&d, &["init"]);
        assert!(pre_push_hook(&d).is_none());
        std::fs::create_dir_all(d.join(".husky/_")).unwrap();
        std::fs::write(d.join(".husky/_/pre-push"), "#!/bin/sh\n").unwrap();
        run(&d, &["config", "core.hooksPath", ".husky/_"]);
        assert!(pre_push_hook(&d).is_some());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// An expired push says who was running and its last lines — not « rien ».
    #[test]
    fn un_push_expire_dit_ce_qui_tournait() {
        let limit = std::time::Duration::from_secs(600);
        let silent = push_expired(limit, true, &[]);
        assert!(silent.contains("hook pre-push"));
        assert!(silent.contains("rien écrit pendant ces 600 s"));
        let lines: Vec<String> = (0..15).map(|i| format!("ligne {i}")).collect();
        let said = push_expired(PUSH_TIMEOUT, false, &lines);
        assert!(said.contains("ligne 14") && said.contains("ligne 5"));
        assert!(!said.contains("ligne 4\n"));
        assert!(said.contains("identifiants"));
    }

    fn run(dir: &Path, args: &[&str]) {
        git(dir, args).unwrap_or_else(|e| panic!("git {args:?}: {e}"));
    }

    /// The whole release path on real repositories: a branch never pushed, a
    /// `HEAD` that moves under the screen, a remote that moved ahead.
    #[test]
    fn pousse_ce_qui_a_ete_vu() {
        let tmp = std::env::temp_dir().join(format!("bv-push-{}", now()));
        let remote = tmp.join("remote.git");
        let a = tmp.join("a");
        let b = tmp.join("b");
        std::fs::create_dir_all(&tmp).unwrap();
        run(&tmp, &["init", "--bare", "-b", "main", remote.to_str().unwrap()]);
        for d in [&a, &b] {
            run(&tmp, &["clone", remote.to_str().unwrap(), d.to_str().unwrap()]);
            run(d, &["config", "user.email", "t@t"]);
            run(d, &["config", "user.name", "t"]);
            run(d, &["checkout", "-b", "main"]);
        }
        let commit = |d: &Path, f: &str| {
            std::fs::write(d.join(f), f).unwrap();
            run(d, &["add", "-A"]);
            run(d, &["commit", "-m", f]);
        };
        let head = |d: &Path| git(d, &["rev-parse", "HEAD"]).unwrap().trim().to_string();

        // A first push, with no tracking: it used to read as "nothing to push".
        commit(&a, "one");
        let p = pending_of(&a).unwrap();
        assert!(p.fresh);
        assert_eq!(p.commits.len(), 1);
        assert_eq!(p.target, "origin/main");
        assert_eq!(push_seen(&a, &p.head, &|_| {}).unwrap().status, "pushed");
        // …and the branch now tracks what it created.
        assert!(git(&a, &["rev-parse", "@{upstream}"]).is_ok());
        assert!(pending_of(&a).unwrap().commits.is_empty());

        // A commit arrives after the screen read: nothing leaves.
        commit(&a, "two");
        let seen = pending_of(&a).unwrap().head;
        commit(&a, "three");
        assert_eq!(push_seen(&a, &seen, &|_| {}).unwrap().status, "moved");
        assert_eq!(pending_of(&a).unwrap().commits.len(), 2);

        // The remote moved ahead: said as such, so the screen can offer a pull.
        run(&b, &["pull", "origin", "main"]);
        run(&b, &["branch", "--set-upstream-to=origin/main"]);
        commit(&b, "four");
        run(&b, &["push"]);
        run(&a, &["fetch"]);
        let h = head(&a);
        assert_eq!(push_seen(&a, &h, &|_| {}).unwrap().status, "behind");
        // Diverged: only our own work is listed, not theirs reversed.
        let p = pending_of(&a).unwrap();
        assert_eq!(p.commits.len(), 2);
        assert!(p.files.iter().all(|f| f.path != "four"));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
