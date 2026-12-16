//! Nettoyer un enregistrement de session avant qu'il entre dans le dépôt.
//!
//! Une bande (`rpc::Tape`) enregistre tout ce que l'agent dit, et l'agent parle
//! de la machine où il tourne : les connecteurs du compte claude.ai, les
//! compétences et extensions installées, les instructions globales de la
//! personne (qu'un résumé de compactage reprend), les chemins, le nom
//! d'utilisateur, l'adresse du compte, le nom de la machine. Rien de tout ça
//! n'est utile au rejeu, qui ne regarde que les méthodes et l'enchaînement.
//!
//! Deux passes : une **par message** (on retire ce qu'on sait être personnel,
//! en gardant la forme), puis une **sur le texte** (chemins, nom, adresses),
//! et une vérification qui dit ce qui resterait (`leaks`).

use serde_json::{json, Value};

/// Ce qui remplace un texte retiré.
pub const REMOVED: &str = "[retiré de l'enregistrement]";

/// Notifications Codex qui ne parlent que de la machine : les serveurs MCP
/// de la personne, le contrôle à distance (nom de la machine, identifiant
/// d'installation). Le rejeu n'en a pas besoin.
const DROPPED: [&str; 2] = ["mcpServer/startupStatus/updated", "remoteControl/status/changed"];

/// Un outil intégré de Claude Code ou l'un des nôtres ; le reste (connecteurs
/// claude.ai, serveurs MCP de la personne) ne sort pas.
fn keep_tool(name: &str) -> bool {
    !name.starts_with("mcp__") || name.starts_with("mcp__better-vibes__")
}

/// Nettoie un message de la bande. `false` : le message ne doit pas y figurer.
pub fn frame(f: &mut Value) -> bool {
    if f.get("method").and_then(Value::as_str).is_some_and(|m| DROPPED.contains(&m)) {
        return false;
    }
    // Claude : le message d'ouverture du SDK décrit tout l'environnement.
    if let Some(m) = f.pointer_mut("/params/message") {
        sdk(m);
    }
    // Claude : la réponse à `open` (nos commandes, le compte).
    if let Some(r) = f.get_mut("result").filter(|r| r.get("commands").is_some() && r.get("models").is_some()) {
        if let Some(list) = r.get_mut("commands").and_then(Value::as_array_mut) {
            list.retain(|c| c.get("builtin").and_then(Value::as_bool) == Some(true));
        }
        r["account"] = Value::Null;
    }
    // Codex : le compte (adresse) et les fichiers d'instructions de la machine.
    if let Some(r) = f.get_mut("result") {
        if let Some(a) = r.get_mut("account").filter(|a| a.is_object()) {
            a["email"] = json!("user@example.invalid");
        }
        if r.get("instructionSources").is_some() {
            r["instructionSources"] = json!([]);
        }
    }
    true
}

fn sdk(m: &mut Value) {
    let kind = m.get("type").and_then(Value::as_str).unwrap_or("").to_string();
    let sub = m.get("subtype").and_then(Value::as_str).unwrap_or("").to_string();
    if kind == "system" && sub == "init" {
        for k in ["mcp_servers", "slash_commands", "skills", "plugins", "terminal_slash_commands"] {
            if m.get(k).is_some() {
                m[k] = json!([]);
            }
        }
        for k in ["memory_paths", "messaging_socket_path", "scratchpad_path", "powershell_path"] {
            if let Some(o) = m.as_object_mut() {
                o.remove(k);
            }
        }
        if let Some(tools) = m.get_mut("tools").and_then(Value::as_array_mut) {
            tools.retain(|t| t.as_str().is_some_and(keep_tool));
        }
    }
    // La liste des commandes qui change en route : celles des compétences,
    // extensions et connecteurs de la personne.
    if kind == "system" && sub == "commands_changed" {
        for k in ["commands", "slash_commands"] {
            if m.get(k).is_some() {
                m[k] = json!([]);
            }
        }
    }
    // Un résumé de compactage reprend ce que l'agent savait, instructions de
    // la personne comprises : on garde le message, pas son contenu.
    if kind == "user" {
        let synthetic = m.get("isSynthetic").and_then(Value::as_bool) == Some(true)
            || m.get("isCompactSummary").and_then(Value::as_bool) == Some(true);
        if synthetic {
            if let Some(msg) = m.get_mut("message") {
                msg["content"] = json!(REMOVED);
            }
        }
    }
}

/// Ce qu'il faut retirer du texte, propre à la machine où l'on enregistre.
#[derive(Debug, Clone, Default)]
pub struct Personal {
    /// Les dossiers à remplacer, avec leur remplaçant (`<home>`, `<workspace>`).
    pub paths: Vec<(String, String)>,
    /// Les mots à remplacer partout (nom d'utilisateur, nom de la machine).
    pub words: Vec<String>,
}

impl Personal {
    /// Ce que la machine dit d'elle-même : dossier personnel, utilisateur,
    /// nom de la machine.
    pub fn of_this_machine() -> Personal {
        let mut p = Personal::default();
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            p.paths.push((home.to_string_lossy().to_string(), "<home>".into()));
        }
        for var in ["USERNAME", "USER", "COMPUTERNAME", "HOSTNAME"] {
            if let Some(v) = std::env::var(var).ok().filter(|v| v.len() > 2) {
                p.words.push(v);
            }
        }
        p
    }
}

/// La passe sur le texte : chemins (sous toutes leurs écritures), mots,
/// adresses électroniques.
pub fn text(raw: &str, personal: &Personal) -> String {
    let mut out = raw.to_string();
    for (from, to) in &personal.paths {
        if from.len() > 3 {
            for v in [from.clone(), from.replace('\\', "\\\\"), from.replace('\\', "/")] {
                out = out.replace(&v, to);
            }
        }
    }
    for w in &personal.words {
        out = replace_ci(&out, w, "user");
    }
    emails(&out)
}

fn replace_ci(s: &str, word: &str, to: &str) -> String {
    let lower = s.to_lowercase();
    let w = word.to_lowercase();
    if w.is_empty() || lower.len() != s.len() {
        return s.replace(word, to);
    }
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    for (i, _) in lower.match_indices(&w) {
        out.push_str(&s[last..i]);
        out.push_str(to);
        last = i + w.len();
    }
    out.push_str(&s[last..]);
    out
}

/// Remplace tout ce qui ressemble à une adresse électronique.
pub fn emails(s: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '%' | '+' | '-');
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' {
            let mut a = out.len();
            while a > 0 && out[..a].chars().last().is_some_and(word) {
                a -= out[..a].chars().last().unwrap().len_utf8();
            }
            let mut b = i + 1;
            while b < chars.len() && word(chars[b]) {
                b += 1;
            }
            let domain: String = chars[i + 1..b].iter().collect();
            if a < out.len() && domain.contains('.') && !domain.ends_with('.') {
                out.truncate(a);
                out.push_str("user@example.invalid");
                i = b;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// Une bande entière : message par message, puis le texte.
pub fn tape(raw: &str, personal: &Personal) -> String {
    let mut out = String::new();
    for line in raw.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(mut entry) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(f) = entry.get_mut("frame") {
            if !frame(f) {
                continue;
            }
        }
        out.push_str(&entry.to_string());
        out.push('\n');
    }
    text(&out, personal)
}

/// Ce qui ressemble encore à quelque chose de personnel dans une bande :
/// vide si elle est propre.
pub fn leaks(tape: &str, personal: &Personal) -> Vec<String> {
    let mut found = vec![];
    let lower = tape.to_lowercase();
    for (needle, why) in [
        ("mcp__claude_ai", "un connecteur claude.ai"),
        ("\"claude.ai ", "un connecteur claude.ai"),
        ("this session is being continued", "un résumé de compactage"),
        ("system-reminder", "un rappel système (instructions)"),
        ("contents of ", "le contenu d'un fichier d'instructions"),
        (":\\\\users\\\\", "un chemin de la machine"),
        ("c:/users/", "un chemin de la machine"),
        ("/home/", "un chemin de la machine"),
        ("/users/", "un chemin de la machine"),
    ] {
        if lower.contains(needle) {
            found.push(format!("{why} ({needle})"));
        }
    }
    for w in &personal.words {
        if w.len() > 2 && lower.contains(&w.to_lowercase()) {
            found.push(format!("le mot « {w} »"));
        }
    }
    for (path, _) in &personal.paths {
        if path.len() > 3 && tape.contains(path.as_str()) {
            found.push(format!("le dossier {path}"));
        }
    }
    if emails(tape) != tape {
        found.push("une adresse électronique".into());
    }
    found.sort();
    found.dedup();
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn machine() -> Personal {
        Personal {
            paths: vec![("C:\\Users\\Ada".into(), "<home>".into())],
            words: vec!["Ada".into(), "MYPC".into()],
        }
    }

    #[test]
    fn l_ouverture_de_claude_ne_dit_plus_rien_de_la_machine() {
        let raw = json!({ "dir": "in", "frame": { "method": "sdk", "params": { "message": {
            "type": "system", "subtype": "init",
            "tools": ["Bash", "mcp__claude_ai_Gmail__create_draft", "mcp__better-vibes__plan"],
            "mcp_servers": [{ "name": "claude.ai Gmail" }],
            "skills": ["perso"], "slash_commands": ["perso"], "plugins": [{ "name": "x" }],
            "memory_paths": { "auto": "C:\\Users\\Ada\\.claude" }
        } } } })
        .to_string();
        let out = tape(&raw, &machine());
        let v: Value = serde_json::from_str(out.trim()).unwrap();
        let m = &v["frame"]["params"]["message"];
        assert_eq!(m["tools"], json!(["Bash", "mcp__better-vibes__plan"]));
        assert_eq!(m["mcp_servers"], json!([]));
        assert!(m.get("memory_paths").is_none());
        assert!(leaks(&out, &machine()).is_empty(), "{:?}", leaks(&out, &machine()));
    }

    #[test]
    fn un_resume_de_compactage_perd_son_contenu() {
        let raw = json!({ "dir": "in", "frame": { "method": "sdk", "params": { "message": {
            "type": "user", "isSynthetic": true,
            "message": { "role": "user", "content": "This session is being continued… <system-reminder> mail ada@x.io" }
        } } } })
        .to_string();
        assert!(!leaks(&raw, &machine()).is_empty());
        let out = tape(&raw, &machine());
        assert!(out.contains(REMOVED));
        assert!(leaks(&out, &machine()).is_empty(), "{:?}", leaks(&out, &machine()));
    }

    #[test]
    fn codex_perd_ses_serveurs_et_son_adresse() {
        let raw = [
            json!({ "dir": "in", "frame": { "method": "mcpServer/startupStatus/updated", "params": { "name": "node_repl" } } }),
            json!({ "dir": "in", "frame": { "method": "remoteControl/status/changed", "params": { "serverName": "MYPC" } } }),
            json!({ "dir": "in", "frame": { "id": 2, "result": { "account": { "type": "chatgpt", "email": "ada@x.io" } } } }),
        ]
        .map(|v| v.to_string())
        .join("\n");
        let out = tape(&raw, &machine());
        assert_eq!(out.lines().count(), 1);
        assert!(out.contains("user@example.invalid"));
        assert!(leaks(&out, &machine()).is_empty());
    }

    #[test]
    fn les_chemins_et_les_noms() {
        let s = text(r#"{"cwd":"C:\\Users\\Ada\\w","p":"C:/Users/Ada/x","h":"mypc"}"#, &machine());
        assert!(!s.contains("Ada") && !s.to_lowercase().contains("mypc"), "{s}");
    }
}
