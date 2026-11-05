//! The second look before a push.
//!
//! Two readers, and they don't have the same standing:
//!
//! - **the checks** are a machine reading the diff: a key, an `.env`, a
//!   conflict marker. Instant, free, and always true — they come with the list
//!   of what's leaving, before anything else;
//! - **the review** is a model reading the same diff, allowed to open the
//!   files around it. Slow, generated, sometimes wrong — it arrives after, and
//!   the screen is decidable without it.
//!
//! **Neither one blocks.** They say; the human decides, and “push anyway” is
//! always on the screen. A review that held the release would be a second
//! owner of the repository, and a wrong one now and then.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::git::{self, FileChange, Outgoing};
use crate::held::held;
use crate::projects::SharedStore;

/// One thing worth stopping for. The same shape for both readers: the screen
/// lists them together, the reader's name is in `kind`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    /// `attention` — could break or leak; `note` — worth a glance.
    pub level: String,
    /// `secret`, `env`, `key`, `conflict`, `debug`, `heavy` for the checks —
    /// the screen words them in its own language. `review` for the model,
    /// whose words are in `text`.
    pub kind: String,
    pub file: String,
    pub line: Option<u32>,
    /// For a check, what was found (masked when it's a secret). For the
    /// review, the sentence.
    pub text: String,
}

/// Past this, nobody reads the list any more: the first ones say enough.
const MAX_CHECKS: usize = 40;
/// A binary heavier than this, sent into a history that keeps it forever.
const HEAVY: u64 = 5 * 1024 * 1024;

/// Generated or vendored: nobody wrote them, so nobody left anything in them.
fn generated(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.ends_with(".lock")
        || name == "package-lock.json"
        || name == "pnpm-lock.yaml"
        || name.ends_with(".min.js")
        || name.ends_with(".map")
}

/// A secrets file, by its name. The templates are what you're *meant* to commit.
fn env_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    (name == ".env" || name.starts_with(".env."))
        && ![".example", ".sample", ".template", ".dist", ".defaults"]
            .iter()
            .any(|s| name.ends_with(s))
}

/// A private key, by its name.
fn key_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    ["id_rsa", "id_ed25519", "id_ecdsa"].contains(&name)
        || [".pem", ".key", ".p12", ".pfx"].iter().any(|s| name.ends_with(s))
}

fn token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Well-known token prefixes, with the length of what must follow for it to be
/// a token rather than a word in a sentence or in this very list.
const PREFIXES: &[(&str, usize)] = &[
    ("sk-ant-", 20),
    ("sk-proj-", 20),
    ("sk_live_", 16),
    ("rk_live_", 16),
    ("ghp_", 30),
    ("gho_", 30),
    ("github_pat_", 30),
    ("glpat-", 20),
    ("xoxb-", 20),
    ("xoxp-", 20),
    ("AKIA", 16),
    ("AIza", 35),
];

/// The secret on this line, masked, if there is one.
fn secret_in(line: &str) -> Option<String> {
    // Split so that this file doesn't flag itself on the day it is pushed.
    let pem = ["-----BEGIN", "PRIVATE KEY-----"];
    if line.contains(pem[0]) && line.contains(pem[1]) {
        return Some(format!("{} … {}", pem[0], pem[1]));
    }
    for (prefix, min) in PREFIXES {
        let mut from = 0;
        while let Some(at) = line[from..].find(prefix) {
            let start = from + at;
            // Glued to a word before it, it's an identifier, not a token.
            let glued = line[..start].chars().last().is_some_and(token_char);
            let tail: String = line[start + prefix.len()..]
                .chars()
                .take_while(|c| token_char(*c))
                .collect();
            if !glued && tail.chars().count() >= *min {
                return Some(format!("{prefix}{}…", tail.chars().take(4).collect::<String>()));
            }
            from = start + prefix.len();
        }
    }
    None
}

/// Left in by mistake, in the languages of this kind of project.
fn debug_in(path: &str, line: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next().unwrap_or("");
    let code = line.trim_start();
    // Split for the same reason as above.
    let dbg = concat!("dbg", "!(");
    let log = concat!("console", ".log(");
    let stop = concat!("debug", "ger;");
    match ext {
        "rs" if code.contains(dbg) => Some("dbg!"),
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "vue" | "svelte" => {
            if code.contains(log) {
                Some("console.log")
            } else if code.starts_with(stop) {
                Some("debugger")
            } else {
                None
            }
        }
        _ => None,
    }
}

fn conflict_in(line: &str) -> bool {
    line.starts_with("<<<<<<< ") || line.starts_with(">>>>>>> ")
}

/// What a machine sees in what's leaving. **Only added lines are read**: a
/// secret being removed is good news, not a finding.
pub(crate) fn checks(cwd: &Path, out: &Outgoing, files: &[FileChange]) -> Vec<Finding> {
    let mut found: Vec<Finding> = Vec::new();
    let mut push = |level: &str, kind: &str, file: &str, line: Option<u32>, text: String| {
        found.push(Finding {
            level: level.into(),
            kind: kind.into(),
            file: file.into(),
            line,
            text,
        })
    };

    // By name and by weight: what the file *is*, whatever it contains. Only
    // the files that still exist at `head` — deleting an `.env` is the fix.
    for f in files {
        let spec = format!("{}:{}", out.head, f.path);
        let exists = || git::git(cwd, &["cat-file", "-e", &spec]).is_ok();
        if env_file(&f.path) && exists() {
            push("attention", "env", &f.path, None, String::new());
        } else if key_file(&f.path) && exists() {
            push("attention", "key", &f.path, None, String::new());
        }
        if f.binary {
            let size = git::git(cwd, &["cat-file", "-s", &spec])
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            if size > HEAVY {
                push(
                    "note",
                    "heavy",
                    &f.path,
                    None,
                    format!("{:.1}", size as f64 / (1024.0 * 1024.0)),
                );
            }
        }
    }

    // By content, line by line. `-U0`: the added lines and nothing else, each
    // hunk saying where it starts in the new version.
    let diff = git::git(
        cwd,
        &[
            "diff",
            "-U0",
            "--no-color",
            "--no-ext-diff",
            "--no-renames",
            &out.base,
            &out.head,
        ],
    )
    .unwrap_or_default();

    let mut file = String::new();
    let mut at: u32 = 0;
    // One debug note per file: ten `console.log` in a file say the same thing.
    let mut noted: Vec<String> = Vec::new();
    for raw in diff.lines() {
        if let Some(p) = raw.strip_prefix("+++ ") {
            file = p.strip_prefix("b/").unwrap_or(p).trim_matches('"').to_string();
            continue;
        }
        if raw.starts_with("@@") {
            // `@@ -a,b +c,d @@`: `c` is the first new line number.
            at = raw
                .split_whitespace()
                .find_map(|w| w.strip_prefix('+'))
                .and_then(|w| w.split(',').next())
                .and_then(|n| n.parse().ok())
                .unwrap_or(0);
            continue;
        }
        let Some(line) = raw.strip_prefix('+') else { continue };
        let here = (at > 0).then_some(at);
        at = at.saturating_add(1);
        if file.is_empty() || file == "/dev/null" || generated(&file) {
            continue;
        }
        if let Some(s) = secret_in(line) {
            push("attention", "secret", &file, here, s);
        } else if conflict_in(line) {
            push("attention", "conflict", &file, here, String::new());
        } else if let Some(d) = debug_in(&file, line) {
            if !noted.contains(&file) {
                noted.push(file.clone());
                push("note", "debug", &file, here, d.to_string());
            }
        }
    }

    // The serious ones first, then in file order — the order of the diff.
    found.sort_by_key(|f| f.level != "attention");
    found.truncate(MAX_CHECKS);
    found
}

/// What the model says. Generated, so kept apart from the facts: it arrives
/// after, it can be missing.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    /// One sentence: its overall view.
    pub summary: String,
    pub findings: Vec<Finding>,
    /// Non-empty when the review didn't succeed. Said, not hidden: an empty
    /// list after a failure would read as “nothing wrong”.
    pub error: String,
}

#[derive(Debug, Default, Deserialize)]
struct Draft {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    findings: Vec<DraftFinding>,
}

#[derive(Debug, Deserialize)]
struct DraftFinding {
    #[serde(default)]
    level: String,
    #[serde(default)]
    file: String,
    #[serde(default)]
    line: Option<i64>,
    #[serde(default)]
    text: String,
}

/// Same key as the grouping: the content. A new commit changes `head`, so an
/// entry can't describe something else than what it says.
fn cache() -> &'static Mutex<HashMap<String, Review>> {
    static C: OnceLock<Mutex<HashMap<String, Review>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

const REVIEW_PROMPT: &str = r#"Tu relis ce qui est sur le point d'être poussé sur le dépôt distant, juste avant que l'humain décide de le pousser. Tu es dans le dépôt : lis les fichiers dont tu as besoin pour vérifier ce que le diff ne montre pas — un appelant, un type, ce que devient une fonction modifiée ailleurs.

Ne cherche que ce qui mérite qu'on s'arrête : un bug probable, une régression, une faille, une fuite de secret, une perte de données, un oubli (un changement fait à moitié, un cas non traité, un fichier ajouté par erreur). Pas de style, pas de préférences, pas de « on pourrait ».

Réponds UNIQUEMENT par un objet JSON, sans texte autour et sans balises de code, de cette forme :

{
  "summary": "une phrase, 15 mots maximum : ton avis d'ensemble",
  "findings": [
    { "level": "attention", "file": "chemin/tel/que/dans/le/diff", "line": 42, "text": "ce qui ne va pas et ce que ça provoque, en une ou deux phrases" }
  ]
}

Règles :
- level vaut "attention" pour ce qui risque de casser ou de fuiter, "note" pour le reste ;
- file est un des fichiers du diff, écrit comme dans le diff ; line est le numéro dans la nouvelle version, ou null ;
- huit remarques au plus, la plus grave d'abord ; une liste vide est la bonne réponse quand rien ne cloche ;
- ne signale que ce que tu as vérifié. N'invente rien."#;

/// The diff the model reads. Lock files out — thousands of lines nobody wrote.
const MAX_DIFF: usize = 80_000;

/// The model's second look. **Slow, and nobody waits for it**: the modal shows
/// the facts and the checks at once, and this arrives when it arrives.
#[tauri::command]
pub async fn git_pending_review(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    lang: Option<String>,
) -> Result<Review, String> {
    let cwd = git::cwd_of(&store, &project_id, &repo)?;
    let english = lang.as_deref() == Some("en");

    let prepared = tauri::async_runtime::spawn_blocking({
        let cwd = cwd.clone();
        move || -> Option<(String, String, Vec<String>)> {
            let out = git::outgoing(&cwd)?;
            let commits = git::commits_in(&cwd, &out.log());
            if commits.is_empty() {
                return None;
            }
            let files: Vec<String> = git::parse_numstat(
                &git::git(&cwd, &["diff", "--numstat", "--no-renames", &out.base, &out.head])
                    .unwrap_or_default(),
            )
            .into_iter()
            .map(|f| f.path)
            .collect();
            let key = format!("{}|{}|{}|{}", cwd.display(), out.base, out.head, english);

            let subjects = commits
                .iter()
                .map(|c| format!("- {} {}", c.hash, c.subject))
                .collect::<Vec<_>>()
                .join("\n");
            let diff = git::git(
                &cwd,
                &[
                    "diff",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-renames",
                    "-U3",
                    &out.base,
                    &out.head,
                    "--",
                    ".",
                    ":(exclude)*.lock",
                    ":(exclude)**/package-lock.json",
                    ":(exclude)**/pnpm-lock.yaml",
                ],
            )
            .unwrap_or_default();
            let total = diff.chars().count();
            let mut diff: String = diff.chars().take(MAX_DIFF).collect();
            if total > MAX_DIFF {
                diff.push_str(&format!(
                    "\n\n[… diff tronqué : {} caractères de plus. Lis les fichiers concernés pour la suite.]",
                    total - MAX_DIFF
                ));
            }
            let language = if english {
                "\n\nÉcris `summary` et `text` en anglais."
            } else {
                ""
            };
            let prompt = format!(
                "{REVIEW_PROMPT}{language}\n\nCommits :\n{subjects}\n\nDiff :\n{diff}"
            );
            Some((key, prompt, files))
        }
    })
    .await
    .map_err(|e| format!("relecture interrompue : {e}"))?;

    let Some((key, prompt, files)) = prepared else {
        return Ok(Review::default());
    };
    if let Some(hit) = held(cache()).get(&key) {
        return Ok(hit.clone());
    }

    // Allowed to read around the diff, so slower than the grouping: five
    // minutes, and nobody is blocked meanwhile.
    let handle = app.clone();
    let cwd_str = cwd.to_string_lossy().to_string();
    let raw = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd_str,
            "relecture",
            &prompt,
            Some("sonnet"),
            std::time::Duration::from_secs(300),
        )
    })
    .await
    .map_err(|e| format!("relecture interrompue : {e}"))?;

    let raw = match raw {
        Ok(s) => s,
        Err(e) => {
            return Ok(Review {
                error: e,
                ..Default::default()
            })
        }
    };
    let Some(draft) =
        git::extract_json(&raw).and_then(|j| serde_json::from_str::<Draft>(j).ok())
    else {
        return Ok(Review {
            error: format!(
                "unreadable answer ({} characters)",
                raw.trim().chars().count()
            ),
            ..Default::default()
        });
    };

    let review = Review {
        summary: draft.summary.trim().to_string(),
        findings: sift(draft.findings, &files),
        error: String::new(),
    };

    // Only successes are remembered: a failure must stay retryable.
    {
        let mut c = held(cache());
        if c.len() > 32 {
            c.clear();
        }
        c.insert(key, review.clone());
    }
    Ok(review)
}

/// The model has authority over nothing: a file it names must be one that
/// leaves — otherwise the remark stays, but pointing nowhere rather than at a
/// file that isn't in the release.
fn sift(draft: Vec<DraftFinding>, files: &[String]) -> Vec<Finding> {
    let mut out: Vec<Finding> = draft
        .into_iter()
        .filter(|f| !f.text.trim().is_empty())
        .map(|f| {
            let file = f.file.trim().trim_start_matches("b/").to_string();
            let known = files.contains(&file);
            Finding {
                level: if f.level.trim() == "attention" { "attention" } else { "note" }.into(),
                kind: "review".into(),
                line: if known {
                    f.line.filter(|n| *n > 0).map(|n| n as u32)
                } else {
                    None
                },
                file: if known { file } else { String::new() },
                text: f.text.trim().to_string(),
            }
        })
        .collect();
    out.sort_by_key(|f| f.level != "attention");
    out.truncate(8);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets() {
        let key = format!("{}{}", "sk-ant-", "api03-abcdefghijklmnopqrstuvwxyz");
        assert!(secret_in(&format!("const KEY = \"{key}\";")).is_some());
        // The list of prefixes itself is not a secret.
        assert!(secret_in(r#"("sk-ant-", 20),"#).is_none());
        // Glued to a word: an identifier.
        assert!(secret_in("let mask_AKIAABCDEFGHIJKLMNOP = 1;").is_none());
        assert!(secret_in(&format!("aws = {}{}", "AKIA", "ABCDEFGHIJKLMNOP")).is_some());
    }

    #[test]
    fn files() {
        assert!(env_file(".env"));
        assert!(env_file("app/.env.local"));
        assert!(!env_file(".env.example"));
        assert!(!env_file("src/envfiles.rs"));
        assert!(key_file("certs/server.pem"));
        assert!(!key_file("src/keys.ts"));
    }

    #[test]
    fn debug() {
        let log = concat!("console", ".log(x)");
        assert_eq!(debug_in("a/b.tsx", log), Some("console.log"));
        assert_eq!(debug_in("a/b.md", log), None);
        assert_eq!(debug_in("a.rs", concat!("dbg", "!(x);")), Some("dbg!"));
    }

    #[test]
    fn sifted() {
        let draft = vec![
            DraftFinding { level: "note".into(), file: "a.rs".into(), line: Some(3), text: "x".into() },
            DraftFinding { level: "attention".into(), file: "ghost.rs".into(), line: Some(9), text: "y".into() },
            DraftFinding { level: "attention".into(), file: "a.rs".into(), line: None, text: " ".into() },
        ];
        let out = sift(draft, &["a.rs".to_string()]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].level, "attention");
        assert_eq!(out[0].file, "");
        assert_eq!(out[0].line, None);
        assert_eq!(out[1].line, Some(3));
    }
}
