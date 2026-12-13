//! `session/update` d'ACP → nos événements.
//!
//! Tout ce que l'interface savait de l'adaptateur Claude vit maintenant ici :
//! les phrases de compactage, les noms de champs des outils de Claude Code,
//! la façon dont il colle le nom d'un outil MCP.

use serde_json::Value;

use crate::event::{
    ConfigChoice, ConfigOption, Diff, Event, McpRef, Phase, PlanEntry, SlashCommand, Tool,
    ToolStatus, TurnDone, TurnUsage,
};

/// Le texte d'un bloc de contenu ACP (`{type: "text", text}`).
fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(text_of).collect(),
        Value::Object(_) => content.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
        _ => String::new(),
    }
}

/// Un compactage, reconnu là où il se montre : son texte.
///
/// L'adaptateur l'**aplatit** : quoi que signale le moteur, il en sort trois
/// `agent_message_chunk` portant trois phrases anglaises littérales. Ce ne sont
/// pas des mots du modèle, ce sont des constantes d'une dépendance qu'on
/// épingle (`@agentclientprotocol/claude-agent-acp`). Si elles dérivent, l'échec
/// est visible et sans danger : la phrase s'affiche comme le message qu'elle
/// était déjà.
fn compaction(text: &str) -> Option<(Phase, Option<String>)> {
    let s = text.trim();
    if s == "Compacting..." {
        return Some((Phase::Running, None));
    }
    if s == "Compacting completed." {
        return Some((Phase::Done, None));
    }
    let rest = s.strip_prefix("Compacting failed")?;
    let reason = rest.trim_start_matches([':', '.', ' ']).trim();
    Some((Phase::Failed, (!reason.is_empty()).then(|| reason.to_string())))
}

/// Les champs qui disent de quoi parle un appel, dans l'ordre. Ce sont ceux
/// des outils de Claude Code : `Read` parle de son chemin, `Grep` de son
/// motif, `Bash` de sa commande.
const TELLING: [&str; 10] = [
    "file_path",
    "path",
    "pattern",
    "command",
    "query",
    "url",
    "description",
    "prompt",
    "name",
    "id",
];

fn brief_of(raw: &Value) -> Option<String> {
    let o = raw.as_object()?;
    let nonblank = |v: &&Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    let pick = TELLING
        .iter()
        .filter_map(|k| o.get(*k))
        .find(nonblank)
        .or_else(|| o.values().find(nonblank))?
        .as_str()?;
    // Une ligne : une commande sur plusieurs casserait la rangée.
    let head = pick.trim().lines().next().unwrap_or("").trim();
    Some(head.chars().take(200).collect())
}

/// La `description` que l'outil Bash de Claude Code demande à chaque commande.
fn said_of(raw: &Value) -> Option<String> {
    let d = raw.get("description")?.as_str()?.trim();
    (!d.is_empty()).then(|| d.lines().next().unwrap_or("").to_string())
}

/// Le genre de sous-agent lancé — `subagent_type`, qui survit au renommage de
/// l'outil (`Task` puis `Agent`).
fn agent_of(raw: &Value) -> Option<String> {
    let k = raw.get("subagent_type")?.as_str()?.trim();
    (!k.is_empty()).then(|| k.to_string())
}

/// Tout l'appel, pour le pli. Borné : le transcrit est écrit sur disque.
fn input_of(raw: &Value) -> Option<String> {
    let o = raw.as_object()?;
    if o.is_empty() {
        return None;
    }
    let s = serde_json::to_string_pretty(raw).ok()?;
    Some(s.chars().take(4000).collect())
}

/// `mcp__serveur__outil`, la façon dont Claude Code nomme un outil MCP.
pub fn mcp_of(title: &str) -> Option<McpRef> {
    let rest = title.trim().strip_prefix("mcp__")?;
    let (server, tool) = rest.split_once("__")?;
    (!server.is_empty() && !tool.is_empty()).then(|| McpRef {
        server: server.to_string(),
        tool: tool.to_string(),
    })
}

fn diffs_of(content: &Value) -> Vec<Diff> {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c.get("type").and_then(Value::as_str) == Some("diff"))
        .map(|c| Diff {
            path: c.get("path").and_then(Value::as_str).unwrap_or("").to_string(),
            // `oldText` nul pour une création : c'est un ajout entier.
            old_text: c.get("oldText").and_then(Value::as_str).unwrap_or("").to_string(),
            new_text: c.get("newText").and_then(Value::as_str).unwrap_or("").to_string(),
            patch: None,
        })
        .collect()
}

fn status_of(s: Option<&str>) -> Option<ToolStatus> {
    match s? {
        "pending" => Some(ToolStatus::Pending),
        "in_progress" => Some(ToolStatus::InProgress),
        "completed" => Some(ToolStatus::Completed),
        "failed" => Some(ToolStatus::Failed),
        _ => None,
    }
}

fn tool_of(u: &Value, announce: bool) -> Tool {
    let raw = u.get("rawInput").cloned().unwrap_or(Value::Null);
    let title = u.get("title").and_then(Value::as_str).filter(|t| !t.is_empty());
    let kind = u.get("kind").and_then(Value::as_str);
    Tool {
        id: u.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string(),
        // À l'annonce il faut un titre, quitte à prendre le genre de l'outil.
        title: title
            .or(if announce { kind } else { None })
            .map(str::to_string)
            .or_else(|| announce.then(|| "outil".to_string())),
        status: status_of(u.get("status").and_then(Value::as_str))
            .or(if announce { Some(ToolStatus::Pending) } else { None }),
        brief: brief_of(&raw),
        said: said_of(&raw),
        input: input_of(&raw),
        agent: agent_of(&raw),
        // Bash comme PowerShell portent leur texte dans `command`.
        shell: kind == Some("execute") || raw.get("command").is_some_and(Value::is_string),
        mcp: title.and_then(mcp_of),
        diffs: u.get("content").map(diffs_of).unwrap_or_default(),
    }
}

/// Les réglages tels qu'ACP les décrit — c'est déjà notre forme, on ne garde
/// que ce qui peut se choisir.
pub fn config_of(raw: Option<&Value>) -> Vec<ConfigOption> {
    raw.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|o| {
            let options = o.get("options")?.as_array()?;
            Some(ConfigOption {
                id: o.get("id")?.as_str()?.to_string(),
                name: o.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                current_value: o.get("currentValue").and_then(Value::as_str).map(str::to_string),
                options: options
                    .iter()
                    .filter_map(|c| {
                        Some(ConfigChoice {
                            value: c.get("value")?.as_str()?.to_string(),
                            name: c
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            description: c
                                .get("description")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        })
                    })
                    .collect(),
            })
        })
        .collect()
}

pub fn commands_of(raw: Option<&Value>) -> Vec<SlashCommand> {
    raw.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            Some(SlashCommand {
                name: c.get("name")?.as_str().filter(|n| !n.is_empty())?.to_string(),
                description: c.get("description").and_then(Value::as_str).map(str::to_string),
            })
        })
        .collect()
}

/// Un `session/update`, traduit. Vide pour ce qu'on ne montre pas.
pub fn update(params: &Value) -> Vec<Event> {
    let Some(u) = params.get("update") else { return vec![] };
    let kind = u.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");
    match kind {
        "agent_message_chunk" => {
            let text = text_of(u.get("content").unwrap_or(&Value::Null));
            match compaction(&text) {
                Some((state, reason)) => vec![Event::Compaction { state, reason }],
                None => vec![Event::Text { text }],
            }
        }
        "agent_thought_chunk" => {
            vec![Event::Thought { text: text_of(u.get("content").unwrap_or(&Value::Null)) }]
        }
        "tool_call" => vec![Event::Tool(tool_of(u, true))],
        "tool_call_update" => vec![Event::Tool(tool_of(u, false))],
        "plan" => vec![Event::Plan {
            entries: u
                .get("entries")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|e| {
                    Some(PlanEntry {
                        text: e.get("content")?.as_str().filter(|s| !s.is_empty())?.to_string(),
                        status: e
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("pending")
                            .to_string(),
                    })
                })
                .collect(),
        }],
        "config_option_update" => vec![Event::Config { options: config_of(u.get("configOptions")) }],
        "available_commands_update" => {
            vec![Event::Commands { commands: commands_of(u.get("availableCommands")) }]
        }
        "usage_update" => vec![Event::Usage {
            used: u.get("used").and_then(Value::as_u64).unwrap_or(0),
            size: u.get("size").and_then(Value::as_u64).unwrap_or(0),
            cost: u.pointer("/cost/amount").and_then(Value::as_f64),
        }],
        _ => vec![],
    }
}

/// La réponse à `session/prompt` : la raison de l'arrêt et le décompte du tour.
pub fn turn_done(result: &Value) -> TurnDone {
    let n = |k: &str| result.pointer(&format!("/usage/{k}")).and_then(Value::as_u64).unwrap_or(0);
    TurnDone {
        stop_reason: result
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("end_turn")
            .to_string(),
        usage: result.get("usage").filter(|u| u.is_object()).map(|_| TurnUsage {
            input: n("inputTokens"),
            output: n("outputTokens"),
            cache_read: n("cachedReadTokens"),
            cache_write: n("cachedWriteTokens"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn one(update: Value) -> Event {
        let mut v = super::update(&json!({ "update": update }));
        assert_eq!(v.len(), 1, "{v:?}");
        v.remove(0)
    }

    #[test]
    fn le_compactage_n_est_pas_une_parole() {
        assert_eq!(
            one(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Compacting..." } })),
            Event::Compaction { state: Phase::Running, reason: None }
        );
        assert_eq!(
            one(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Compacting failed: aborted" } })),
            Event::Compaction { state: Phase::Failed, reason: Some("aborted".into()) }
        );
        assert_eq!(
            one(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Bonjour" } })),
            Event::Text { text: "Bonjour".into() }
        );
    }

    #[test]
    fn un_appel_shell_dit_sa_commande_et_son_but() {
        let Event::Tool(t) = one(json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "c1",
            "title": "Bash",
            "kind": "execute",
            "status": "pending",
            "rawInput": { "command": "ls -la\nsecond", "description": "Lister" }
        })) else { panic!() };
        assert_eq!(t.brief.as_deref(), Some("ls -la"));
        assert_eq!(t.said.as_deref(), Some("Lister"));
        assert!(t.shell);
        assert_eq!(t.status, Some(ToolStatus::Pending));
    }

    #[test]
    fn un_outil_mcp_se_reconnait_par_son_serveur() {
        let Event::Tool(t) = one(json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "c2",
            "title": "mcp__better-vibes__service_start",
            "rawInput": { "id": "web" }
        })) else { panic!() };
        assert_eq!(t.mcp, Some(McpRef { server: "better-vibes".into(), tool: "service_start".into() }));
    }

    #[test]
    fn une_mise_a_jour_ne_remet_pas_de_titre() {
        let Event::Tool(t) = one(json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "c1",
            "status": "completed",
            "content": [{ "type": "diff", "path": "a.txt", "oldText": null, "newText": "x" }]
        })) else { panic!() };
        assert_eq!(t.title, None);
        assert_eq!(t.diffs[0].old_text, "");
        assert_eq!(t.diffs[0].new_text, "x");
    }

    #[test]
    fn le_tour_rend_son_decompte() {
        let d = turn_done(&json!({ "stopReason": "end_turn", "usage": { "inputTokens": 3, "outputTokens": 4, "cachedReadTokens": 5, "cachedWriteTokens": 6 } }));
        assert_eq!(d.usage, Some(TurnUsage { input: 3, output: 4, cache_read: 5, cache_write: 6 }));
    }
}
