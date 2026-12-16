//! Messages du SDK Claude Agent → nos événements.
//!
//! Le programme Node (`sidecar/claude.mjs`) relaie chaque message du SDK tel
//! quel ; tout ce qu'il faut savoir de leur forme est ici, et testé ici.
//!
//! **Seul le fil principal parle.** Un sous-agent (lancé par l'outil `Agent`)
//! a ses propres messages, marqués `parent_tool_use_id` : on ne les montre
//! pas un par un — l'appel qui l'a lancé dit déjà qu'il travaille.

use std::collections::HashMap;

use serde_json::Value;

use crate::event::{
    ConfigChoice, ConfigOption, Diff, Event, Limit, McpRef, Phase, Tool, ToolStatus, TurnDone,
    TurnUsage,
};

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn first_line(text: &str) -> String {
    text.trim().lines().next().unwrap_or("").trim().chars().take(200).collect()
}

/// Les champs qui disent de quoi parle un appel, dans l'ordre : ceux des
/// outils de Claude Code (`Read` parle de son chemin, `Grep` de son motif,
/// `Bash` de sa commande).
const TELLING: [&str; 10] =
    ["file_path", "path", "pattern", "command", "query", "url", "description", "prompt", "name", "id"];

fn brief_of(input: &Value) -> Option<String> {
    let o = input.as_object()?;
    let pick = TELLING
        .iter()
        .filter_map(|k| o.get(*k))
        .chain(o.values())
        .find_map(|v| v.as_str().filter(|s| !s.trim().is_empty()))?;
    Some(first_line(pick))
}

fn pretty(v: &Value) -> Option<String> {
    if v.as_object().is_none_or(|o| o.is_empty()) {
        return None;
    }
    Some(serde_json::to_string_pretty(v).ok()?.chars().take(4000).collect())
}

/// `mcp__serveur__outil`, la façon dont Claude Code nomme un outil MCP.
pub fn mcp_of(name: &str) -> Option<McpRef> {
    let rest = name.strip_prefix("mcp__")?;
    let (server, tool) = rest.split_once("__")?;
    (!server.is_empty() && !tool.is_empty())
        .then(|| McpRef { server: server.into(), tool: tool.into() })
}

/// Ce qu'un outil d'écriture va changer, lu dans ce qu'on lui demande.
fn diffs_of(name: &str, input: &Value) -> Vec<Diff> {
    let path = s(input, "file_path").unwrap_or("").to_string();
    match name {
        "Edit" => vec![Diff {
            path,
            old_text: s(input, "old_string").unwrap_or("").into(),
            new_text: s(input, "new_string").unwrap_or("").into(),
            patch: None,
        }],
        "MultiEdit" => input
            .get("edits")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|e| Diff {
                path: path.clone(),
                old_text: s(e, "old_string").unwrap_or("").into(),
                new_text: s(e, "new_string").unwrap_or("").into(),
                patch: None,
            })
            .collect(),
        "Write" => vec![Diff {
            path,
            new_text: s(input, "content").unwrap_or("").into(),
            ..Default::default()
        }],
        _ => vec![],
    }
}

/// Un appel d'outil annoncé par Claude.
pub fn tool_of(block: &Value) -> Tool {
    let name = s(block, "name").unwrap_or("tool");
    let input = block.get("input").cloned().unwrap_or(Value::Null);
    let mcp = mcp_of(name);
    Tool {
        id: s(block, "id").unwrap_or("").to_string(),
        title: Some(mcp.as_ref().map_or(name.to_string(), |m| m.tool.clone())),
        status: Some(ToolStatus::InProgress),
        brief: brief_of(&input),
        said: s(&input, "description").map(first_line),
        input: pretty(&input),
        agent: s(&input, "subagent_type").map(str::to_string),
        shell: matches!(name, "Bash" | "PowerShell"),
        mcp,
        diffs: vec![],
    }
}

/// Le groupe d'une limite de Claude : la fenêtre de cinq heures, ou la semaine.
fn group_of(kind: &str) -> &'static str {
    if kind.starts_with("five_hour") {
        "session"
    } else {
        "weekly"
    }
}

/// Une limite telle que Claude l'annonce (`rate_limit_event`).
pub fn limit_of(info: &Value) -> Option<Limit> {
    let kind = s(info, "rateLimitType").unwrap_or("five_hour").to_string();
    Some(Limit {
        group: group_of(&kind).into(),
        percent: info.get("utilization").and_then(Value::as_f64).map(|u| u * 100.0),
        status: s(info, "status").map(str::to_string),
        resets_at: info.get("resetsAt").and_then(Value::as_i64),
        kind,
    })
}

/// Ce qu'il faut retenir d'un message à l'autre.
#[derive(Default)]
pub struct Translator {
    /// Les appels du fil principal en cours : leur nom et ce qu'ils changent,
    /// pour le dire quand le résultat arrive.
    calls: HashMap<String, (String, Vec<Diff>)>,
    /// La taille de la fenêtre de contexte du modèle, apprise par `result`.
    window: u64,
    compacting: bool,
}

impl Translator {
    pub fn message(&mut self, m: &Value) -> Vec<Event> {
        let root = m.get("parent_tool_use_id").is_none_or(Value::is_null);
        match s(m, "type") {
            Some("stream_event") if root => self.stream(m.get("event").unwrap_or(&Value::Null)),
            Some("assistant") if root => m
                .pointer("/message/content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|b| s(b, "type") == Some("tool_use"))
                .map(|b| {
                    let t = tool_of(b);
                    let name = s(b, "name").unwrap_or("").to_string();
                    let diffs = diffs_of(&name, b.get("input").unwrap_or(&Value::Null));
                    self.calls.insert(t.id.clone(), (name, diffs));
                    Event::Tool(t)
                })
                .collect(),
            Some("user") if root => m
                .pointer("/message/content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|b| s(b, "type") == Some("tool_result"))
                .filter_map(|b| {
                    let id = s(b, "tool_use_id")?.to_string();
                    let failed = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                    let (_, diffs) = self.calls.remove(&id).unwrap_or_default();
                    Some(Event::Tool(Tool {
                        id,
                        status: Some(if failed { ToolStatus::Failed } else { ToolStatus::Completed }),
                        // Un changement refusé n'a rien changé.
                        diffs: if failed { vec![] } else { diffs },
                        ..Default::default()
                    }))
                })
                .collect(),
            Some("system") => self.system(m),
            Some("rate_limit_event") => m
                .get("rate_limit_info")
                .and_then(limit_of)
                .map(|l| vec![Event::Limits { limits: vec![l] }])
                .unwrap_or_default(),
            Some("result") => {
                if let Some(w) = m
                    .get("modelUsage")
                    .and_then(Value::as_object)
                    .and_then(|mu| mu.values().filter_map(|u| u.get("contextWindow")?.as_u64()).max())
                {
                    self.window = w;
                }
                vec![]
            }
            _ => vec![],
        }
    }

    fn stream(&mut self, e: &Value) -> Vec<Event> {
        match s(e, "type") {
            Some("content_block_delta") => match e.pointer("/delta/type").and_then(Value::as_str) {
                Some("text_delta") => vec![Event::Text {
                    text: e.pointer("/delta/text").and_then(Value::as_str).unwrap_or("").into(),
                }],
                Some("thinking_delta") => vec![Event::Thought {
                    text: e.pointer("/delta/thinking").and_then(Value::as_str).unwrap_or("").into(),
                }],
                _ => vec![],
            },
            // Le remplissage de la fenêtre : ce que coûte d'entrée l'appel qui
            // commence, cache compris.
            Some("message_start") => {
                let u = e.pointer("/message/usage");
                let n = |k: &str| u.and_then(|u| u.get(k)).and_then(Value::as_u64).unwrap_or(0);
                let used = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
                if used == 0 {
                    return vec![];
                }
                vec![Event::Usage { used, size: self.window, cost: None }]
            }
            _ => vec![],
        }
    }

    fn system(&mut self, m: &Value) -> Vec<Event> {
        match s(m, "subtype") {
            Some("status") => {
                if s(m, "status") == Some("compacting") {
                    if self.compacting {
                        return vec![];
                    }
                    self.compacting = true;
                    return vec![Event::Compaction { state: Phase::Running, reason: None }];
                }
                match s(m, "compact_result") {
                    Some(r) if self.compacting => {
                        self.compacting = false;
                        let failed = r != "success";
                        vec![Event::Compaction {
                            state: if failed { Phase::Failed } else { Phase::Done },
                            reason: if failed { s(m, "compact_error").map(str::to_string) } else { None },
                        }]
                    }
                    _ => vec![],
                }
            }
            Some("compact_boundary") if self.compacting => {
                self.compacting = false;
                vec![Event::Compaction { state: Phase::Done, reason: None }]
            }
            // Une limite marquée sur la frontière sans annonce avant (un
            // compactage automatique) : on dit au moins qu'il a eu lieu.
            Some("compact_boundary") => vec![
                Event::Compaction { state: Phase::Running, reason: None },
                Event::Compaction { state: Phase::Done, reason: None },
            ],
            Some("api_retry") => vec![Event::Retry {
                attempt: m.get("attempt").and_then(Value::as_u64).unwrap_or(1) as u32,
                reason: s(m, "error").map(str::to_string),
            }],
            _ => vec![],
        }
    }
}

/// Ce qu'un `result` dit du tour.
#[derive(Debug, PartialEq)]
pub enum Ending {
    Done(TurnDone),
    /// Un morceau de tour coupé par un message glissé : le tour continue.
    Segment(TurnUsage),
    Failed(Value),
}

pub fn usage_of(m: &Value) -> Option<TurnUsage> {
    let u = m.get("usage").filter(|u| u.is_object())?;
    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    Some(TurnUsage {
        input: n("input_tokens"),
        output: n("output_tokens"),
        cache_read: n("cache_read_input_tokens"),
        cache_write: n("cache_creation_input_tokens"),
    })
}

/// Les fins de tour qui sont des échecs même quand `subtype` dit `success`.
const FAILED_REASONS: [&str; 7] = [
    "api_error",
    "blocking_limit",
    "prompt_too_long",
    "budget_exhausted",
    "malformed_tool_use_exhausted",
    "model_error",
    "image_error",
];

/// Lit un `result`. `steered` : un message a été glissé dans ce tour, donc un
/// segment coupé n'est pas la fin. `cancelled` : on a demandé l'arrêt.
pub fn ending(m: &Value, steered: bool, cancelled: bool) -> Ending {
    let reason = s(m, "terminal_reason").unwrap_or("");
    let usage = usage_of(m);
    let aborted = matches!(reason, "aborted_streaming" | "aborted_tools");
    if aborted && steered && !cancelled {
        return Ending::Segment(usage.unwrap_or_default());
    }
    let errors: Vec<String> = m
        .get("errors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|e| !e.starts_with("[ede_diagnostic]"))
        .map(str::to_string)
        .collect();
    let interrupted = aborted
        || cancelled
        || errors.iter().any(|e| e.to_lowercase().contains("interrupt") || e.to_lowercase().contains("cancel"));
    if interrupted {
        return Ending::Done(TurnDone { stop_reason: "cancelled".into(), usage });
    }
    let subtype = s(m, "subtype").unwrap_or("");
    let is_error = m.get("is_error").and_then(Value::as_bool).unwrap_or(false);
    let status = m.get("api_error_status").and_then(Value::as_u64);
    if subtype != "success" || is_error || FAILED_REASONS.contains(&reason) || matches!(status, Some(429 | 529)) {
        let message = if !errors.is_empty() {
            errors.join("\n")
        } else {
            s(m, "result").map(str::to_string).unwrap_or_else(|| format!("le tour a échoué ({subtype} {reason})"))
        };
        return Ending::Failed(serde_json::json!({ "message": message, "reason": reason, "status": status }));
    }
    Ending::Done(TurnDone {
        stop_reason: s(m, "stop_reason").unwrap_or("end_turn").to_string(),
        usage,
    })
}

/// Les commandes que Claude Code comprend (`initializationResult().commands`).
pub fn commands_of(raw: Option<&Value>) -> Vec<crate::event::SlashCommand> {
    raw.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            Some(crate::event::SlashCommand {
                name: s(c, "name").filter(|n| !n.is_empty())?.to_string(),
                description: s(c, "description").map(str::to_string),
            })
        })
        .collect()
}

/// Un modèle annoncé par Claude Code (`initializationResult().models`).
#[derive(Debug, Clone, PartialEq)]
pub struct Model {
    pub value: String,
    pub name: String,
    pub description: Option<String>,
    pub efforts: Vec<String>,
}

pub fn models_of(list: &Value) -> Vec<Model> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            Some(Model {
                value: s(m, "value")?.to_string(),
                name: s(m, "displayName").or(s(m, "value"))?.to_string(),
                description: s(m, "description").map(str::to_string),
                efforts: m
                    .get("supportedEffortLevels")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|e| e.as_str().map(str::to_string))
                    .collect(),
            })
        })
        .collect()
}

/// Le modèle et l'effort, tels que l'interface les montre.
pub fn options_of(models: &[Model], model: &str, effort: Option<&str>) -> Vec<ConfigOption> {
    let mut out = vec![ConfigOption {
        id: "model".into(),
        name: "Model".into(),
        current_value: Some(model.to_string()),
        options: models
            .iter()
            .map(|m| ConfigChoice { value: m.value.clone(), name: m.name.clone(), description: m.description.clone() })
            .collect(),
    }];
    if let Some(m) = models.iter().find(|m| m.value == model).filter(|m| !m.efforts.is_empty()) {
        out.push(ConfigOption {
            id: "effort".into(),
            name: "Effort".into(),
            current_value: effort.map(str::to_string),
            options: m
                .efforts
                .iter()
                .map(|e| ConfigChoice { value: e.clone(), name: e.clone(), description: None })
                .collect(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn le_texte_vient_des_morceaux_du_fil_principal() {
        let mut t = Translator::default();
        let delta = |parent: Value| json!({
            "type": "stream_event", "parent_tool_use_id": parent,
            "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "ok" } }
        });
        assert_eq!(t.message(&delta(Value::Null)), vec![Event::Text { text: "ok".into() }]);
        assert!(t.message(&delta(json!("toolu_1"))).is_empty(), "un sous-agent ne parle pas dans le fil");
    }

    #[test]
    fn une_ecriture_dit_ce_qu_elle_change_a_la_fin() {
        let mut t = Translator::default();
        let call = json!({ "type": "assistant", "parent_tool_use_id": null, "message": { "content": [
            { "type": "tool_use", "id": "t1", "name": "Edit",
              "input": { "file_path": "a.txt", "old_string": "x", "new_string": "y" } }
        ] } });
        let Event::Tool(tool) = &t.message(&call)[0] else { panic!() };
        assert_eq!(tool.title.as_deref(), Some("Edit"));
        assert_eq!(tool.brief.as_deref(), Some("a.txt"));
        let done = json!({ "type": "user", "parent_tool_use_id": null, "message": { "content": [
            { "type": "tool_result", "tool_use_id": "t1", "is_error": false }
        ] } });
        let Event::Tool(end) = &t.message(&done)[0] else { panic!() };
        assert_eq!(end.status, Some(ToolStatus::Completed));
        assert_eq!(end.diffs[0].new_text, "y");
    }

    #[test]
    fn un_outil_mcp_et_le_shell() {
        let bash = tool_of(&json!({ "id": "b", "name": "Bash", "input": { "command": "git status", "description": "État" } }));
        assert!(bash.shell);
        assert_eq!(bash.said.as_deref(), Some("État"));
        let plan = tool_of(&json!({ "id": "p", "name": "mcp__better-vibes__plan", "input": { "title": "x" } }));
        assert_eq!(plan.mcp, Some(McpRef { server: "better-vibes".into(), tool: "plan".into() }));
        assert_eq!(plan.title.as_deref(), Some("plan"));
    }

    #[test]
    fn le_compactage_annonce_puis_fini() {
        let mut t = Translator::default();
        assert_eq!(
            t.message(&json!({ "type": "system", "subtype": "status", "status": "compacting" })),
            vec![Event::Compaction { state: Phase::Running, reason: None }]
        );
        assert_eq!(
            t.message(&json!({ "type": "system", "subtype": "status", "status": null, "compact_result": "success" })),
            vec![Event::Compaction { state: Phase::Done, reason: None }]
        );
    }

    #[test]
    fn les_limites_du_forfait() {
        let l = limit_of(&json!({ "status": "allowed_warning", "resetsAt": 1779846000, "rateLimitType": "seven_day", "utilization": 0.82 })).unwrap();
        assert_eq!(l.group, "weekly");
        assert_eq!(l.percent.map(|p| p.round()), Some(82.0));
        assert_eq!(l.status.as_deref(), Some("allowed_warning"));
    }

    #[test]
    fn les_fins_de_tour() {
        let ok = json!({ "type": "result", "subtype": "success", "is_error": false, "stop_reason": "end_turn",
            "usage": { "input_tokens": 3, "output_tokens": 4, "cache_read_input_tokens": 5, "cache_creation_input_tokens": 6 } });
        assert_eq!(
            ending(&ok, false, false),
            Ending::Done(TurnDone { stop_reason: "end_turn".into(), usage: Some(TurnUsage { input: 3, output: 4, cache_read: 5, cache_write: 6 }) })
        );
        let cut = json!({ "type": "result", "subtype": "success", "terminal_reason": "aborted_tools" });
        assert!(matches!(ending(&cut, true, false), Ending::Segment(_)));
        assert!(matches!(ending(&cut, false, true), Ending::Done(TurnDone { ref stop_reason, .. }) if stop_reason == "cancelled"));
        let limit = json!({ "type": "result", "subtype": "success", "is_error": true, "api_error_status": 429, "result": "rate limited" });
        assert!(matches!(ending(&limit, false, false), Ending::Failed(_)));
        let missing = json!({ "type": "result", "subtype": "error_during_execution", "errors": ["No conversation found with session ID: x"] });
        assert!(matches!(ending(&missing, false, false), Ending::Failed(_)));
    }

    #[test]
    fn l_effort_depend_du_modele() {
        let models = models_of(&json!([
            { "value": "opus", "displayName": "Opus", "supportedEffortLevels": ["low", "high"] },
            { "value": "haiku", "displayName": "Haiku" }
        ]));
        assert_eq!(options_of(&models, "opus", Some("high")).len(), 2);
        assert_eq!(options_of(&models, "haiku", None).len(), 1);
    }
}
