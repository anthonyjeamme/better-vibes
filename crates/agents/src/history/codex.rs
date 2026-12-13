//! Les sessions de Codex : `~/.codex/sessions/AAAA/MM/JJ/rollout-<horodatage>-<id>.jsonl`.
//!
//! Rangées par date, pas par projet : le projet se lit dans la première ligne
//! (`session_meta`, qui porte le `cwd`). Chaque ligne est `{timestamp, type,
//! payload}` ; ce qu'on lit :
//! - `response_item` / `message` : ce que l'humain et l'agent se sont dit ;
//! - `response_item` / `reasoning` : le résumé de sa réflexion ;
//! - `event_msg` / `item_completed` : les commandes, modifications, appels MCP ;
//! - `event_msg` / `task_started`, `task_complete`, `turn_aborted` : les tours ;
//! - `event_msg` / `token_count` : le contexte relu ;
//! - `token_usage_record` : les jetons de chaque appel au modèle, avec le modèle.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{modified_ms, relative, Context, Past, CODEX};

/// Ce que dit la première ligne d'un fichier.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Meta {
    pub id: String,
    pub cwd: String,
    /// Le programme qui a ouvert la session : `better-vibes` pour nous.
    pub originator: String,
}

/// `sdk` pour ce que l'atelier a lancé, `cli` pour le reste — même partage que
/// chez Claude.
pub fn origin_of(originator: &str) -> &'static str {
    if originator == "better-vibes" {
        "sdk"
    } else {
        "cli"
    }
}

pub fn meta_of(line: &str) -> Option<Meta> {
    let v: Value = serde_json::from_str(line).ok()?;
    if v.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let p = v.get("payload")?;
    let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    Some(Meta { id: s("id"), cwd: s("cwd"), originator: s("originator") })
}

fn first_line(path: &Path) -> Option<String> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    std::io::BufReader::new(file).lines().next()?.ok()
}

/// Tous les fichiers de session, quel que soit le projet.
fn all(home: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.filter_map(Result::ok) {
            let p = e.path();
            if p.is_dir() {
                // AAAA/MM/JJ : trois niveaux, pas plus.
                if depth < 3 {
                    walk(&p, depth + 1, out);
                }
            } else if p.extension().is_some_and(|x| x == "jsonl")
                && p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("rollout-"))
            {
                out.push(p);
            }
        }
    }
    let mut out = Vec::new();
    walk(&home.join("sessions"), 0, &mut out);
    out
}

/// L'identifiant d'un fichier : les 36 derniers caractères de son nom (un UUID).
pub fn id_of(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_string_lossy().to_string();
    let n = stem.chars().count();
    let id: String = stem.chars().skip(n.checked_sub(36)?).collect();
    (id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')).then_some(id)
}

/// Les fichiers de ce projet — sous-dossiers compris —, avec leur en-tête.
pub fn files_of(home: &Path, root: &Path) -> Vec<(PathBuf, Meta)> {
    all(home)
        .into_iter()
        .filter_map(|p| {
            let meta = meta_of(&first_line(&p)?)?;
            relative(root, Path::new(&meta.cwd))?;
            Some((p, meta))
        })
        .collect()
}

pub fn find(home: &Path, id: &str) -> Option<PathBuf> {
    let suffix = format!("-{id}.jsonl");
    all(home)
        .into_iter()
        .find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().ends_with(&suffix)))
}

pub fn cwd(path: &Path) -> Option<PathBuf> {
    let meta = meta_of(&first_line(path)?)?;
    (!meta.cwd.is_empty()).then(|| PathBuf::from(meta.cwd))
}

/// Les morceaux de texte d'un message.
fn texts(p: &Value) -> Vec<&str> {
    p.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| c.get("text").and_then(Value::as_str))
        .collect()
}

/// Ce que l'humain a dit dans cette ligne, s'il a dit quelque chose. Codex
/// glisse lui-même des messages « utilisateur » (`<environment_context>`…) :
/// ils commencent par `<`, comme chez Claude.
fn human(v: &Value, ctx: Context) -> Option<String> {
    let p = v.get("payload")?;
    if v.get("type").and_then(Value::as_str) != Some("response_item")
        || p.get("type").and_then(Value::as_str) != Some("message")
        || p.get("role").and_then(Value::as_str) != Some("user")
    {
        return None;
    }
    let text = ctx.spoken(&texts(p));
    let text = text.trim();
    (!text.is_empty() && !text.starts_with('<')).then(|| text.to_string())
}

const MAX_LINES: usize = 400;

fn describe(path: &Path, meta: &Meta, ctx: Context) -> Option<Past> {
    use std::io::BufRead;
    let id = id_of(path).or_else(|| (!meta.id.is_empty()).then(|| meta.id.clone()))?;
    let m = path.metadata().ok();
    let file = std::fs::File::open(path).ok()?;
    let preview = std::io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .take(MAX_LINES)
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
        .find_map(|v| human(&v, ctx))
        .map(|t| t.chars().take(160).collect::<String>())?;
    Some(Past {
        id,
        provider: CODEX.into(),
        started: modified_ms(m.as_ref()),
        // Codex ne nomme pas ses sessions dans le fichier : le titre de
        // l'onglet, quand il y en a un, est posé par l'application.
        title: String::new(),
        preview,
        size: m.as_ref().map(|m| m.len()).unwrap_or(0),
        origin: origin_of(&meta.originator).into(),
        cwd: meta.cwd.clone(),
    })
}

pub fn list(home: &Path, root: &Path, ctx: Context) -> Vec<Past> {
    files_of(home, root)
        .iter()
        .filter_map(|(p, meta)| describe(p, meta, ctx))
        .collect()
}

/// Le dernier tour s'est-il arrêté en plein milieu ? Un `task_started` sans
/// `task_complete` ni `turn_aborted` après lui.
pub fn mid_turn(lines: &[String]) -> bool {
    for line in lines.iter().rev() {
        if !line.contains("\"event_msg\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v.pointer("/payload/type").and_then(Value::as_str) {
            Some("task_started") => return true,
            Some("task_complete") | Some("turn_aborted") => return false,
            _ => continue,
        }
    }
    false
}

fn tool_entry(item: &Value) -> Option<Value> {
    let s = |k: &str| item.get(k).and_then(Value::as_str);
    let first = |t: &str| t.trim().lines().next().unwrap_or("").chars().take(200).collect::<String>();
    let (title, brief) = match s("type")? {
        "CommandExecution" => {
            // La commande sans l'enveloppe du shell : le dernier argument.
            let cmd = item
                .get("parsed_cmd")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|c| c.get("cmd").and_then(Value::as_str)).collect::<Vec<_>>().join(" && "))
                .filter(|c| !c.is_empty())
                .or_else(|| {
                    item.get("command")
                        .and_then(Value::as_array)
                        .and_then(|a| a.last())
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            ("Shell".to_string(), first(&cmd))
        }
        "FileChange" => {
            let paths: Vec<&str> = item
                .get("changes")
                .and_then(|c| c.as_object().map(|o| o.keys().map(String::as_str).collect()).or_else(|| {
                    c.as_array().map(|a| a.iter().filter_map(|x| x.get("path").and_then(Value::as_str)).collect())
                }))
                .unwrap_or_default();
            let brief = match paths.as_slice() {
                [one] => one.to_string(),
                many => format!("{} fichiers", many.len()),
            };
            ("Edit".to_string(), brief)
        }
        "McpToolCall" => (s("tool").unwrap_or("mcp").to_string(), String::new()),
        "WebSearch" => ("Web search".to_string(), first(s("query").unwrap_or(""))),
        "DynamicToolCall" => (s("tool").unwrap_or("outil").to_string(), String::new()),
        _ => return None,
    };
    let status = match s("status") {
        Some("failed") | Some("declined") => "failed",
        _ => "completed",
    };
    Some(json!({
        "kind": "tool",
        "id": s("id").unwrap_or(""),
        "title": title,
        "status": status,
        "brief": brief,
    }))
}

/// Des lignes du journal, en entrées de fil dans notre format.
pub fn entries(lines: &[String], ctx: Context, out: &mut Vec<Value>) {
    for line in lines {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(p) = v.get("payload") else { continue };
        let kind = p.get("type").and_then(Value::as_str);
        match v.get("type").and_then(Value::as_str) {
            Some("response_item") => match kind {
                Some("message") => match p.get("role").and_then(Value::as_str) {
                    Some("user") => {
                        if let Some(text) = human(&v, ctx) {
                            out.push(json!({ "kind": "user", "text": text }));
                        }
                    }
                    Some("assistant") => {
                        let text = texts(p).join("");
                        if !text.trim().is_empty() {
                            out.push(json!({ "kind": "agent", "text": text }));
                        }
                    }
                    _ => {}
                },
                Some("reasoning") => {
                    let text = p
                        .get("summary")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|s| s.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    if !text.trim().is_empty() {
                        out.push(json!({ "kind": "thought", "text": text }));
                    }
                }
                _ => {}
            },
            Some("event_msg") if kind == Some("item_completed") => {
                if let Some(e) = p.get("item").and_then(tool_entry) {
                    out.push(e);
                }
            }
            _ => {}
        }
    }
}

/// Le contexte relu au dernier appel (`last_token_usage.total_tokens`, la même
/// mesure que la jauge en direct), et quand.
pub fn weigh(lines: &[String]) -> (u64, i64) {
    let mut best = (0, 0);
    for line in lines {
        if !line.contains("\"token_count\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(used) = v
            .pointer("/payload/info/last_token_usage/total_tokens")
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)
        else {
            continue;
        };
        let at = v
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(super::usage::millis)
            .unwrap_or(0);
        best = (used, at);
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    // Des lignes réelles d'un fil de nos essais, chemins anonymisés et texte
    // des instructions de base coupé.
    const META: &str = r#"{"timestamp":"2026-12-13T03:27:17.473Z","ordinal":0,"type":"session_meta","payload":{"session_id":"01a26d70-c741-7213-b31c-186b3a9fa4ca","id":"01a26d70-c741-7213-b31c-186b3a9fa4ca","timestamp":"2026-12-13T03:27:17.321Z","cwd":"C:\\w\\projet\\scratch","originator":"better-vibes","cli_version":"0.177.4","source":"vscode","model_provider":"openai","base_instructions":{"text":"You are Codex…"}}}"#;
    const ENV: &str = r#"{"timestamp":"2026-12-13T03:27:21.436Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n  <cwd>C:\\w\\projet\\scratch</cwd>\n</environment_context>"}]}}"#;
    const ASK: &str = r#"{"timestamp":"2026-12-13T03:27:21.437Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"(contexte de test)\n---"},{"type":"input_text","text":"Réponds seulement : ok"}]}}"#;
    const STARTED: &str = r#"{"timestamp":"2026-12-13T03:27:17.473Z","ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"t1","model_context_window":258400}}"#;
    const COUNT: &str = r#"{"timestamp":"2026-12-13T03:27:22.732Z","ordinal":17,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":13298,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0,"total_tokens":13303},"last_token_usage":{"input_tokens":13298,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0,"total_tokens":13303},"model_context_window":258400}}}"#;
    const SAID: &str = r#"{"timestamp":"2026-12-13T03:27:22.740Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[],"logprobs":[]}]}}"#;
    const DONE: &str = r#"{"timestamp":"2026-12-13T03:27:22.751Z","ordinal":18,"type":"event_msg","payload":{"type":"task_complete","turn_id":"t1","last_agent_message":"ok"}}"#;
    const CMD: &str = r#"{"timestamp":"2026-12-13T03:30:36.077Z","ordinal":112,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"exec-5a3f","command":["C:\\WINDOWS\\powershell.exe","-Command","git --version"],"cwd":"file:///C:/w/projet/scratch","parsed_cmd":[{"type":"unknown","cmd":"git --version"}],"status":"completed","aggregated_output":"git version 2.56.1\n","exit_code":0}}}"#;

    fn l(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| s.to_string()).collect()
    }

    fn ctx() -> Context<'static> {
        Context { opening: "Tu réponds depuis better-vibes," }
    }

    #[test]
    fn l_en_tete_dit_le_projet_et_l_origine() {
        let m = meta_of(META).unwrap();
        assert_eq!(m.cwd, r"C:\w\projet\scratch");
        assert_eq!(origin_of(&m.originator), "sdk");
        assert_eq!(meta_of(ASK), None);
    }

    #[test]
    fn l_identifiant_est_la_fin_du_nom() {
        let p = Path::new("rollout-2026-12-13T07-27-17-01a26d70-c741-7213-b31c-186b3a9fa4ca.jsonl");
        assert_eq!(id_of(p).as_deref(), Some("01a26d70-c741-7213-b31c-186b3a9fa4ca"));
        assert_eq!(id_of(Path::new("court.jsonl")), None);
    }

    #[test]
    fn le_fil_relu_ecarte_l_environnement_et_notre_contexte() {
        let mut out = Vec::new();
        entries(&l(&[META, ENV, ASK, STARTED, COUNT, SAID, CMD, DONE]), ctx(), &mut out);
        assert_eq!(out[0], json!({ "kind": "user", "text": "Réponds seulement : ok" }));
        assert_eq!(out[1], json!({ "kind": "agent", "text": "ok" }));
        assert_eq!(out[2]["title"], "Shell");
        assert_eq!(out[2]["brief"], "git --version");
        assert_eq!(out.len(), 3);
    }

    #[test]
    fn un_tour_sans_fin_est_un_tour_coupe() {
        assert!(!mid_turn(&l(&[META, STARTED, SAID, DONE])));
        assert!(mid_turn(&l(&[META, STARTED, SAID, DONE, ASK, STARTED, CMD])));
        let aborted = r#"{"timestamp":"x","type":"event_msg","payload":{"type":"turn_aborted","reason":"interrupted"}}"#;
        assert!(!mid_turn(&l(&[STARTED, aborted])));
        assert!(!mid_turn(&[]));
    }

    #[test]
    fn le_poids_est_le_dernier_appel() {
        let (used, at) = weigh(&l(&[META, COUNT, SAID]));
        assert_eq!(used, 13303);
        assert!(at > 0);
    }

    #[test]
    fn une_session_se_trouve_et_se_decrit_sur_le_disque() {
        let home = std::env::temp_dir().join(format!("bv-codex-history-{}", std::process::id()));
        let day = home.join("sessions").join("2026").join("12").join("13");
        std::fs::create_dir_all(&day).unwrap();
        let file = day.join("rollout-2026-12-13T07-27-17-01a26d70-c741-7213-b31c-186b3a9fa4ca.jsonl");
        std::fs::write(&file, [META, ENV, ASK, STARTED, SAID, DONE].join("\n")).unwrap();

        let root = Path::new(r"C:\w\projet");
        let list = list(&home, root, ctx());
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0].id, "01a26d70-c741-7213-b31c-186b3a9fa4ca");
        assert_eq!(list[0].preview, "Réponds seulement : ok");
        assert_eq!(list[0].origin, "sdk");
        assert_eq!(find(&home, "01a26d70-c741-7213-b31c-186b3a9fa4ca"), Some(file.clone()));
        assert_eq!(cwd(&file), Some(PathBuf::from(r"C:\w\projet\scratch")));
        // Un autre projet ne la voit pas.
        assert!(super::list(&home, Path::new(r"C:\ailleurs"), ctx()).is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }
}
