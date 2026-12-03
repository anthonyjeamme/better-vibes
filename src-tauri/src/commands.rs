//! A project's commands: short scripts, declared with typed parameters, that
//! run, answer, and are gone.
//!
//! Where a service is something you keep running and a build something you
//! wait for, a command is a **gesture**: « put the office shutter at 40 % »,
//! « how are the shutters ». It is meant to be fired from afar — the voice
//! connector (`supabase/functions/voice`) asks for one, the phone bridge
//! (`src/store/bridge.ts`) runs it here and sends the result back.
//!
//! Definitions live in `<project>/.better-vibes/commands.json`, next to
//! `services.json`, versioned with the project.
//!
//! **Safety is the whole design.** What runs from afar is only ever a
//! declaration of this file, never text that came over the wire:
//!
//! - the line is an argv array (`run`), started **without a shell**: no `cmd`,
//!   no `sh`, so `;`, `&&`, `|`, `$( )` mean nothing;
//! - a parameter can only fill a `{name}` slot inside an argument; the program
//!   itself (`run[0]`) takes none;
//! - every parameter is validated against its declared type before anything
//!   starts: an enum value from its list, an integer within its bounds, a text
//!   without control characters and of bounded length; an unknown or missing
//!   parameter refuses the run;
//! - a deadline kills the whole tree.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::Manager;

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "commands.json";
/// Without a declared deadline.
const DEFAULT_TIMEOUT: u64 = 20;
/// Nothing runs longer than this, whatever the file says: a command answers,
/// it doesn't work for an hour.
const MAX_TIMEOUT: u64 = 120;
/// What we keep of each stream: a command answers in a few lines.
const OUTPUT_CAP: usize = 16 * 1024;
const TEXT_MAX: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ParamType {
    /// One value from a closed list.
    Enum { values: Vec<String> },
    /// A whole number, bounded on both sides if declared.
    Int {
        #[serde(default)]
        min: Option<i64>,
        #[serde(default)]
        max: Option<i64>,
    },
    /// Free text: no control characters, bounded length.
    Text {
        #[serde(default, rename = "maxLength")]
        max_length: Option<usize>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Param {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(flatten)]
    pub kind: ParamType,
    /// Taken when the caller says nothing. Without it, the parameter is
    /// required.
    #[serde(default)]
    pub default: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCommand {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Launch folder, relative to the project root. Empty = the root.
    #[serde(default)]
    pub dir: String,
    /// The program and its arguments, **no shell**. `{name}` inside an
    /// argument is replaced by that parameter's validated value.
    pub run: Vec<String>,
    #[serde(default)]
    pub params: Vec<Param>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct CommandFile {
    #[serde(default)]
    pub commands: Vec<ProjectCommand>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    /// `None` when killed at the deadline.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub ms: u64,
}

fn file_path(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    Ok(crate::projects::root_of(store, project_id)?.join(DIR).join(FILE))
}

pub fn read(store: &SharedStore, project_id: &str) -> Result<Vec<ProjectCommand>, String> {
    let path = file_path(store, project_id)?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<CommandFile>(&raw)
            .map(|f| f.commands)
            .map_err(|e| format!("commands.json illisible : {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("lecture impossible : {e}")),
    }
}

/// One parameter's value, checked against its declaration, as the text that
/// goes into the argument.
fn check(p: &Param, v: &Value) -> Result<String, String> {
    match &p.kind {
        ParamType::Enum { values } => {
            let s = match v {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => return Err(format!("{} : une valeur parmi {}", p.name, values.join(", "))),
            };
            if values.iter().any(|x| x == &s) {
                Ok(s)
            } else {
                Err(format!("{} : « {s} » n'est pas parmi {}", p.name, values.join(", ")))
            }
        }
        ParamType::Int { min, max } => {
            let n = match v {
                Value::Number(n) => n
                    .as_i64()
                    .or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)),
                Value::String(s) => s.trim().parse::<i64>().ok(),
                _ => None,
            }
            .ok_or_else(|| format!("{} : un nombre entier", p.name))?;
            if min.is_some_and(|m| n < m) || max.is_some_and(|m| n > m) {
                return Err(format!(
                    "{} : entre {} et {}",
                    p.name,
                    min.map_or("-∞".into(), |m| m.to_string()),
                    max.map_or("+∞".into(), |m| m.to_string())
                ));
            }
            Ok(n.to_string())
        }
        ParamType::Text { max_length } => {
            let s = v
                .as_str()
                .ok_or_else(|| format!("{} : du texte", p.name))?;
            let cap = max_length.unwrap_or(TEXT_MAX).min(1000);
            if s.chars().count() > cap {
                return Err(format!("{} : {cap} caractères au plus", p.name));
            }
            if s.chars().any(|c| c.is_control()) {
                return Err(format!("{} : caractère de contrôle refusé", p.name));
            }
            Ok(s.to_string())
        }
    }
}

/// The argv the command will run with, or why not. Pure: no process, no
/// file — it is what the tests hold to.
pub fn argv(cmd: &ProjectCommand, args: &BTreeMap<String, Value>) -> Result<Vec<String>, String> {
    if cmd.run.is_empty() || cmd.run[0].trim().is_empty() {
        return Err(format!("{} : rien à lancer (run vide)", cmd.id));
    }
    if cmd.run[0].contains('{') {
        return Err(format!("{} : le programme ne prend pas de paramètre", cmd.id));
    }
    for k in args.keys() {
        if !cmd.params.iter().any(|p| &p.name == k) {
            return Err(format!("paramètre inconnu : {k}"));
        }
    }
    let mut values: HashMap<&str, String> = HashMap::new();
    for p in &cmd.params {
        let v = match args.get(&p.name).filter(|v| !v.is_null()) {
            Some(v) => v,
            None => p
                .default
                .as_ref()
                .ok_or_else(|| format!("paramètre manquant : {}", p.name))?,
        };
        values.insert(p.name.as_str(), check(p, v)?);
    }
    Ok(cmd
        .run
        .iter()
        .map(|a| fill(a, &values))
        .collect())
}

/// One pass, left to right: a value that itself contains `{x}` stays as is.
fn fill(arg: &str, values: &HashMap<&str, String>) -> String {
    let mut out = String::new();
    let mut rest = arg;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        match after.find('}').map(|j| (&after[..j], j)) {
            Some((name, j)) if values.contains_key(name) => {
                out.push_str(&values[name]);
                rest = &after[j + 1..];
            }
            _ => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn capped(mut r: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match r.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() < OUTPUT_CAP {
                        let room = OUTPUT_CAP - buf.len();
                        buf.extend_from_slice(&chunk[..n.min(room)]);
                    }
                }
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    })
}

fn execute(
    root: PathBuf,
    cmd: &ProjectCommand,
    args: &BTreeMap<String, Value>,
) -> Result<Outcome, String> {
    let argv = argv(cmd, args)?;
    let dir = if cmd.dir.is_empty() { root.clone() } else { root.join(&cmd.dir) };
    // The launch folder stays inside the project.
    let dir = dir.canonicalize().map_err(|e| format!("dossier introuvable : {e}"))?;
    if !dir.starts_with(root.canonicalize().map_err(|e| e.to_string())?) {
        return Err("dossier hors du projet".into());
    }
    let mut c = Command::new(&argv[0]);
    c.args(&argv[1..])
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    crate::jobs::isolate(&mut c);

    let timeout = Duration::from_secs(cmd.timeout_secs.unwrap_or(DEFAULT_TIMEOUT).clamp(1, MAX_TIMEOUT));
    let start = Instant::now();
    let mut child = c
        .spawn()
        .map_err(|e| format!("lancement impossible de « {} » : {e}", argv[0]))?;
    let out = capped(child.stdout.take().unwrap());
    let err = capped(child.stderr.take().unwrap());
    let (code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(s)) => break (s.code(), false),
            Ok(None) if start.elapsed() >= timeout => {
                crate::services::kill_tree(&mut child);
                let _ = child.wait();
                break (None, true);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(e.to_string()),
        }
    };
    Ok(Outcome {
        code,
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
        timed_out,
        ms: start.elapsed().as_millis() as u64,
    })
}

#[tauri::command]
pub async fn commands_read(
    app: tauri::AppHandle,
    project_id: String,
) -> Result<Vec<ProjectCommand>, String> {
    tauri::async_runtime::spawn_blocking(move || read(&app.state::<SharedStore>(), &project_id))
        .await
        .map_err(|e| e.to_string())?
}

/// Runs a **declared** command by its id. The caller only ever names it and
/// gives values; the line comes from the file, read again now.
#[tauri::command]
pub async fn command_run(
    app: tauri::AppHandle,
    project_id: String,
    id: String,
    args: BTreeMap<String, Value>,
) -> Result<Outcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<SharedStore>();
        let root = crate::projects::root_of(&store, &project_id)?;
        let list = read(&store, &project_id)?;
        let cmd = list
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| format!("commande non déclarée : {id}"))?;
        execute(root, cmd, &args)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn volet() -> ProjectCommand {
        serde_json::from_value(json!({
            "id": "volet", "name": "Volet",
            "run": ["python", "scripts/volets.py", "aller", "{volet}", "--pos={position}"],
            "params": [
                { "name": "volet", "type": "enum", "values": ["porte", "fenetre"] },
                { "name": "position", "type": "int", "min": 0, "max": 100 },
                { "name": "note", "type": "text", "default": "" }
            ]
        }))
        .unwrap()
    }

    fn args(v: Value) -> BTreeMap<String, Value> {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn fills_slots_with_validated_values() {
        let a = argv(&volet(), &args(json!({ "volet": "porte", "position": 40 }))).unwrap();
        assert_eq!(a, ["python", "scripts/volets.py", "aller", "porte", "--pos=40"]);
        let a = argv(&volet(), &args(json!({ "volet": "fenetre", "position": "100" }))).unwrap();
        assert_eq!(a[4], "--pos=100");
    }

    #[test]
    fn refuses_what_is_not_declared() {
        let c = volet();
        assert!(argv(&c, &args(json!({ "volet": "porte; rm -rf /", "position": 4 }))).is_err());
        assert!(argv(&c, &args(json!({ "volet": "porte", "position": 101 }))).is_err());
        assert!(argv(&c, &args(json!({ "volet": "porte", "position": "4 && calc" }))).is_err());
        assert!(argv(&c, &args(json!({ "volet": "porte", "position": 4.5 }))).is_err());
        assert!(argv(&c, &args(json!({ "volet": "porte" }))).is_err());
        assert!(argv(&c, &args(json!({ "volet": "porte", "position": 4, "x": 1 }))).is_err());
        assert!(argv(&c, &args(json!({ "volet": "porte", "position": 4, "note": "a\nb" }))).is_err());
    }

    #[test]
    fn runs_without_shell_and_returns_output() {
        let c: ProjectCommand = serde_json::from_value(json!({
            "id": "v", "name": "v", "run": ["cargo", "--version"], "params": []
        }))
        .unwrap();
        let root = std::env::current_dir().unwrap();
        let o = execute(root, &c, &BTreeMap::new()).unwrap();
        assert_eq!(o.code, Some(0));
        assert!(o.stdout.starts_with("cargo "));
        assert!(!o.timed_out);
    }

    #[test]
    fn program_takes_no_parameter() {
        let mut c = volet();
        c.run[0] = "{volet}".into();
        assert!(argv(&c, &args(json!({ "volet": "porte", "position": 4 }))).is_err());
    }
}
