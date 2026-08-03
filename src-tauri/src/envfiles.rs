//! A folder's environment variable files.
//!
//! `.env`, `.env.local`, Cloudflare's `.dev.vars`, and anything that looks
//! like them. Editing a key meant opening a command-line editor on the
//! machine; that's the kind of chore with no reason to exist in a workshop.
//!
//! **The owner is the folder, never the service.** Three services can share a
//! `dir`, so a single `.env`: attaching them to their caller would make three
//! entries pointing at the same file, and two concurrent edits of the same
//! content. That's exactly the mistake we fixed on dependency installs.
//!
//! **This is not work state.** §6 says work lives in versioned files; a secret
//! doesn't get versioned — versioning it would mean publishing it. So we move
//! nothing: these files stay where the project expects them, since it's the
//! project's own processes that read them. We only read them, rewrite them,
//! and **warn** when git tracks them.
//!
//! Not to be confused with `secrets`: that one keeps **our** keys in the
//! system vault and never hands them back to the interface. Here they are the
//! project's keys, and they have to be real files on disk.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;

use crate::projects::SharedStore;

/// What counts as an environment file.
///
/// **Patterns**, not a list of names: we return what we find in the folder,
/// never what we would have guessed. A project names its environments however
/// it likes — `.env.staging`, `.dev.vars.production` — and a frozen list would
/// miss them silently.
fn looks_like_env(name: &str) -> bool {
    name == ".env"
        || name.starts_with(".env.")
        // Cloudflare Workers: `wrangler dev` reads `.dev.vars`, and
        // `.dev.vars.<environment>` for named environments.
        || name == ".dev.vars"
        || name.starts_with(".dev.vars.")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvFile {
    pub name: String,
    /// How many lines carry an assignment. Enough to tell an empty file from a
    /// full one without showing its content.
    pub entries: usize,
    /// **Tracked by git.** It's the only mistake on this page that costs money:
    /// a key pushed to a repository is a published key.
    pub tracked: bool,
}

fn root_of(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))
}

/// The target folder, with the guarantee that it stays **inside** the project.
///
/// `dir` comes from a service definition, so from a file you can edit by hand:
/// `../../etc` must not open a file outside the project.
fn dir_of(store: &SharedStore, project_id: &str, dir: &str) -> Result<PathBuf, String> {
    let root = root_of(store, project_id)?;
    let target = if dir.trim().is_empty() {
        root.clone()
    } else {
        root.join(dir.trim())
    };
    let (real_root, real) = (
        root.canonicalize().unwrap_or(root),
        target.canonicalize().map_err(|_| "folder not found".to_string())?,
    );
    if !real.starts_with(&real_root) {
        return Err("folder outside the project".into());
    }
    Ok(real)
}

/// A file's path, with the same guarantees plus the one on the name: we only
/// open what looks like an environment file.
fn file_of(
    store: &SharedStore,
    project_id: &str,
    dir: &str,
    name: &str,
) -> Result<PathBuf, String> {
    if !looks_like_env(name) || name.contains('/') || name.contains('\\') {
        return Err(format!("name refused: {name}"));
    }
    Ok(dir_of(store, project_id, dir)?.join(name))
}

/// Does git track this file? The direct question, put to git.
///
/// `ls-files --error-unmatch` exits with a failure when the file isn't tracked
/// — so success is the bad news. With no repository, no git installed, or any
/// doubt: `false`. We'd rather say nothing than cry wolf.
fn tracked(dir: &Path, name: &str) -> bool {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .args(["ls-files", "--error-unmatch", "--", name])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    cmd.status().map(|s| s.success()).unwrap_or(false)
}

/// How many assignments, revealing nothing of what they hold.
fn count_entries(raw: &str) -> usize {
    raw.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#') && l.contains('='))
        .count()
}

/// What we find in the folder. Nothing guessed, nothing created.
#[tauri::command]
pub fn env_files(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    dir: String,
) -> Result<Vec<EnvFile>, String> {
    let target = dir_of(&store, &project_id, &dir)?;
    let Ok(entries) = std::fs::read_dir(&target) else {
        return Ok(Vec::new());
    };

    let mut out: Vec<EnvFile> = entries
        .filter_map(Result::ok)
        .filter(|e| e.path().is_file())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if !looks_like_env(&name) {
                return None;
            }
            let raw = std::fs::read_to_string(e.path()).unwrap_or_default();
            Some(EnvFile {
                entries: count_entries(&raw),
                tracked: tracked(&target, &name),
                name,
            })
        })
        .collect();

    // `.env` first, the rest alphabetically: that's the one you open nine times
    // out of ten.
    out.sort_by(|a, b| (a.name != ".env").cmp(&(b.name != ".env")).then(a.name.cmp(&b.name)));
    Ok(out)
}

/// The raw content. Splitting into lines belongs to the client: it's the one
/// displaying it, and the one that must be able to return the file
/// **unchanged** where nothing was touched.
#[tauri::command]
pub fn env_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    dir: String,
    name: String,
) -> Result<String, String> {
    let path = file_of(&store, &project_id, &dir, &name)?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => Ok(raw),
        // A file you've only just named doesn't exist yet: that's an empty file,
        // not a failure.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("cannot read: {e}")),
    }
}

/// Writes the file as it is.
///
/// **No silent backup, no reformatting.** The client returns the whole text,
/// comments and order included; we don't rewrite what we don't understand.
#[tauri::command]
pub fn env_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    dir: String,
    name: String,
    content: String,
) -> Result<(), String> {
    let path = file_of(&store, &project_id, &dir, &name)?;
    crate::fsx::write_atomic(&path, content).map_err(|e| format!("cannot write: {e}"))
}
