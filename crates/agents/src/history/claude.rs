//! Les sessions de Claude Code : `~/.claude/projects/<dossier encodé>/<id>.jsonl`.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{modified_ms, Context, Past, CLAUDE};

/// Comment Claude Code encode un chemin en nom de dossier : tout ce qui n'est
/// ni lettre, ni chiffre, ni tiret devient un tiret.
pub fn encode(path: &Path) -> String {
    path.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect()
}

/// Combien de lignes on accepte de lire pour décrire une session : on ne veut
/// que le titre et le premier message, et la date vient du système de fichiers.
const MAX_LINES: usize = 400;

/// Les dossiers de rangement du projet, **sous-dossiers compris** : Claude Code
/// range une session sous le dossier d'où elle a été lancée, et les gros fils
/// d'un projet vivent souvent dans `app/` ou `game/`, pas à sa racine.
fn dirs(home: &Path, root: &Path) -> Vec<PathBuf> {
    let Ok(dirs) = std::fs::read_dir(home.join("projects")) else {
        return Vec::new();
    };
    let prefix = encode(root);
    dirs.filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .is_some_and(|n| n == prefix || n.starts_with(&format!("{prefix}-")))
        })
        .collect()
}

/// Les fichiers de session du projet.
pub fn files(home: &Path, root: &Path) -> Vec<PathBuf> {
    dirs(home, root)
        .into_iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.filter_map(Result::ok).map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect()
}

pub fn find(home: &Path, root: &Path, id: &str) -> Option<PathBuf> {
    dirs(home, root)
        .into_iter()
        .map(|d| d.join(format!("{id}.jsonl")))
        .find(|p| p.is_file())
}

/// Le texte des morceaux d'un message (texte seul, ou liste de morceaux).
fn parts_of(content: Option<&Value>) -> Vec<&str> {
    match content {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
            .collect(),
        _ => Vec::new(),
    }
}

/// Assez pour reconnaître une session, sans la lire en entier.
fn describe(path: &Path, ctx: Context) -> Option<Past> {
    use std::io::BufRead;

    let id = path.file_stem()?.to_string_lossy().to_string();
    let meta = path.metadata().ok();
    let started = modified_ms(meta.as_ref());
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);

    let file = std::fs::File::open(path).ok()?;
    let mut preview = String::new();
    let mut title = String::new();
    let mut origin = String::new();
    let mut cwd = String::new();

    for line in std::io::BufReader::new(file).lines().map_while(Result::ok).take(MAX_LINES) {
        if !title.is_empty() && !preview.is_empty() && !cwd.is_empty() {
            break;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(|c| c.as_str()) {
                cwd = c.to_string();
            }
        }
        match v.get("type").and_then(|t| t.as_str()) {
            // Claude Code nomme ses propres sessions.
            Some("ai-title") => {
                if let Some(t) = v.get("aiTitle").and_then(|t| t.as_str()) {
                    title = t.trim().to_string();
                }
                continue;
            }
            Some("user") => {}
            _ => continue,
        }
        if !preview.is_empty() {
            continue;
        }
        let text = ctx.spoken(&parts_of(v.pointer("/message/content")));
        let text = text.trim();
        // Ce que l'outillage injecte ne décrit pas la session.
        if text.is_empty() || text.starts_with('<') {
            continue;
        }
        preview = text.chars().take(160).collect();
        if let Some(e) = v.get("entrypoint").and_then(|e| e.as_str()) {
            origin = if e.starts_with("sdk") { "sdk" } else { "cli" }.to_string();
        }
    }

    (!preview.is_empty() || !title.is_empty()).then_some(Past {
        id,
        provider: CLAUDE.into(),
        started,
        title,
        preview,
        size,
        origin,
        cwd,
    })
}

pub fn list(home: &Path, root: &Path, ctx: Context) -> Vec<Past> {
    files(home, root).iter().filter_map(|p| describe(p, ctx)).collect()
}

/// Le dossier d'où la session a été lancée : chaque ligne de Claude Code porte
/// son `cwd` en clair, on prend le premier.
pub fn cwd(path: &Path) -> Option<PathBuf> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    std::io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .take(MAX_LINES)
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
        .find_map(|v| v.get("cwd").and_then(|c| c.as_str()).map(PathBuf::from))
}

/// Le dernier tour s'est-il arrêté en plein milieu ?
///
/// On remonte jusqu'à la dernière parole — de l'agent ou vers lui :
/// - l'agent a parlé en dernier : fini s'il n'a appelé aucun outil ;
/// - un message vers lui en dernier : interrompu, sauf si c'est l'humain qui a
///   arrêté le tour lui-même.
pub fn mid_turn(lines: &[String]) -> bool {
    for line in lines.iter().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || v.get("isMeta").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let content = v.pointer("/message/content");
        match v.get("type").and_then(Value::as_str) {
            Some("assistant") => {
                return content.and_then(Value::as_array).is_some_and(|parts| {
                    parts.iter().any(|p| p.get("type").and_then(|t| t.as_str()) == Some("tool_use"))
                });
            }
            Some("user") => {
                let text = parts_of(content).join(" ");
                return !text.contains("[Request interrupted by user");
            }
            _ => continue,
        }
    }
    false
}

/// Une ligne du journal, en entrées de fil dans notre format.
pub fn to_entries(v: &Value, ctx: Context, out: &mut Vec<Value>) {
    match v.get("type").and_then(|t| t.as_str()) {
        Some("user") => {
            let text = ctx.spoken(&parts_of(v.pointer("/message/content")));
            let text = text.trim();
            // Ce que l'outillage injecte, l'humain ne l'a pas dit.
            if !text.is_empty() && !text.starts_with('<') {
                out.push(json!({ "kind": "user", "text": text }));
            }
        }
        Some("assistant") => {
            let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else {
                return;
            };
            for b in blocks {
                match b.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                            if !t.trim().is_empty() {
                                out.push(json!({ "kind": "agent", "text": t }));
                            }
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = b.get("thinking").and_then(|t| t.as_str()) {
                            if !t.trim().is_empty() {
                                out.push(json!({ "kind": "thought", "text": t }));
                            }
                        }
                    }
                    Some("tool_use") => {
                        let name = b.get("name").and_then(|t| t.as_str()).unwrap_or("outil");
                        let id = b.get("id").and_then(|t| t.as_str()).unwrap_or("");
                        out.push(json!({ "kind": "tool", "id": id, "title": name, "status": "completed" }));
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// Le dernier enregistrement qui porte un décompte : **le contexte relu, c'est
/// la somme des trois entrées** (sans cache, lue du cache, écrite au cache).
pub fn weigh(lines: &[String]) -> (u64, i64) {
    let mut best: (u64, i64) = (0, 0);
    for line in lines {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(u) = v.pointer("/message/usage") else { continue };
        let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
        let used = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
        if used == 0 {
            continue;
        }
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

    fn lines(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn un_tour_coupe_sur_un_outil_se_voit() {
        let l = lines(&[
            r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Enquête sur un blocage"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Je suis le tour 2."}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"PowerShell"}]}}"#,
        ]);
        assert!(mid_turn(&l));
    }

    #[test]
    fn un_message_sans_reponse_est_un_tour_coupe() {
        let l = lines(&[
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Fini."}]}}"#,
            r#"{"type":"user","message":{"content":"Et maintenant ?"}}"#,
            r#"{"type":"queue-operation","operation":"dequeue"}"#,
        ]);
        assert!(mid_turn(&l));
        let resultat = lines(&[
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}"#,
        ]);
        assert!(mid_turn(&resultat));
    }

    #[test]
    fn un_tour_fini_ou_arrete_par_l_humain_n_est_pas_coupe() {
        let fini = lines(&[
            r#"{"type":"user","message":{"content":"Salut"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Bonjour."}]}}"#,
            r#"{"type":"system","subtype":"turn_duration"}"#,
        ]);
        assert!(!mid_turn(&fini));
        let arrete = lines(&[
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#,
        ]);
        assert!(!mid_turn(&arrete));
        assert!(!mid_turn(&[]));
    }

    #[test]
    fn les_entrees_ecartent_le_contexte_et_gardent_les_outils() {
        let ctx = Context { opening: "Tu réponds depuis better-vibes," };
        let mut out = Vec::new();
        let user: Value = serde_json::from_str(
            r#"{"type":"user","message":{"content":[{"type":"text","text":"Tu réponds depuis better-vibes, …\n---"},{"type":"text","text":"Corrige le test"}]}}"#,
        )
        .unwrap();
        to_entries(&user, ctx, &mut out);
        let agent: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Fait."},{"type":"tool_use","id":"t1","name":"Edit"}]}}"#,
        )
        .unwrap();
        to_entries(&agent, ctx, &mut out);
        assert_eq!(out[0], json!({ "kind": "user", "text": "Corrige le test" }));
        assert_eq!(out[1]["kind"], "thought");
        assert_eq!(out[2]["text"], "Fait.");
        assert_eq!(out[3]["title"], "Edit");
    }

    #[test]
    fn le_poids_est_la_somme_des_trois_entrees() {
        let l = lines(&[
            r#"{"type":"assistant","timestamp":"2026-12-13T03:27:22.000Z","message":{"usage":{"input_tokens":2,"cache_read_input_tokens":100,"cache_creation_input_tokens":10,"output_tokens":5}}}"#,
        ]);
        let (used, at) = weigh(&l);
        assert_eq!(used, 112);
        assert!(at > 0);
    }

    #[test]
    fn un_chemin_s_encode_comme_chez_claude_code() {
        assert_eq!(encode(Path::new(r"C:\a_b\c")), "C--a-b-c");
    }
}
