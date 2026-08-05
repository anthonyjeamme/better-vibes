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
    pub changes: Vec<Change>,
}

fn root(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))
}

/// The folder of one of the project's repositories. An empty `repo` means
/// the root.
fn cwd_of(store: &SharedStore, project_id: &str, repo: &str) -> Result<PathBuf, String> {
    let root = root(store, project_id)?;
    Ok(if repo.is_empty() {
        root
    } else {
        root.join(repo)
    })
}

fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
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
    repos_cache()
        .lock()
        .unwrap()
        .get(&project_id)
        .cloned()
        .unwrap_or_default()
}

fn scan_repos(root: &Path) -> Vec<Repo> {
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
    let root = root(&store, &project_id)?;
    let repos = tauri::async_runtime::spawn_blocking(move || scan_repos(&root))
        .await
        .map_err(|e| format!("reading the repositories was interrupted: {e}"))?;

    repos_cache()
        .lock()
        .unwrap()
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

#[derive(Debug, Serialize)]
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
            &["show", "--stat", "--format=%s%n%n%an · %ad%n", "--date=short", &hash],
        )?;
        let patch = git(&cwd, &["show", "--format=", "--unified=3", &hash])?;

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

#[derive(Debug, Serialize)]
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
fn parse_numstat(raw: &str) -> Vec<FileChange> {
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
/// that matter.
fn commits_in(cwd: &Path, range: &str) -> Vec<Commit> {
    git(
        cwd,
        &[
            "log",
            range,
            "--date=short",
            "--format=%h\u{1f}%ad\u{1f}%an\u{1f}%s",
        ],
    )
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
fn extract_json(raw: &str) -> Option<&str> {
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

fn pending_of(cwd: &Path) -> Result<Pending, String> {
    let commits = commits_in(cwd, "@{upstream}..HEAD");
    if commits.is_empty() {
        return Ok(Pending {
            commits,
            files: Vec::new(),
            tally: Tally::default(),
            touches: HashMap::new(),
        });
    }

    // `--no-renames` in both commands: without it git sometimes writes a rename
    // as `a/{b => c}/d` and the paths stop matching from one command to the
    // other — the relation would join nothing. A rename therefore shows as a
    // deletion plus an addition, which is true and joinable.
    let mut files = parse_numstat(
        &git(
            &cwd,
            &["diff", "--numstat", "--no-renames", "@{upstream}..HEAD"],
        )
        .unwrap_or_default(),
    );
    let touches = parse_touches(
        &git(
            &cwd,
            &[
                "log",
                "@{upstream}..HEAD",
                "--numstat",
                "--no-renames",
                "--format=\u{1e}%h",
            ],
        )
        .unwrap_or_default(),
    );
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
    Ok(Pending {
        commits,
        files,
        tally,
        touches,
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

    let commits = commits_in(&cwd, "@{upstream}..HEAD");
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
    let stat = git(&cwd, &["diff", "--stat", "@{upstream}..HEAD"]).unwrap_or_default();
    let prompt = format!(
        "{PUSH_PROMPT}\n\nCommits :\n{subjects}\n\nFichiers touchés :\n{}",
        stat.chars().take(6000).collect::<String>()
    );

    // Grouping seventy commits by subject asks more than summarising: Haiku let
    // whole swathes through. The timeout can be generous now that nobody waits
    // for it to decide.
    let handle = app.clone();
    let raw_draft = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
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
    let root = root(&store, &project_id)?;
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

    repos_cache()
        .lock()
        .unwrap()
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
        let commits = commits_in(&cwd, "HEAD..@{upstream}");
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

/// Pushes a repository. An explicit, separate gesture: a commit can be caught
/// back, a release can't.
#[tauri::command]
pub async fn git_push(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<String, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || {
        git(&cwd, &["push"]).map(|s| s.trim().to_string())
    })
    .await
    .map_err(|e| format!("push interrompu : {e}"))?
}
