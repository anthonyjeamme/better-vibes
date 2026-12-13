//! Notifications de `codex app-server` → nos événements.
//!
//! Codex parle en « items » : chaque chose qu'il fait (une commande, une
//! modification de fichiers, un appel MCP, un message) naît avec
//! `item/started` et finit avec `item/completed`, avec entre les deux des
//! morceaux de texte (`…/delta`). Un item outil devient un [`Tool`] annoncé
//! puis mis à jour.

use serde_json::Value;

use crate::event::{
    ConfigChoice, Diff, Event, McpRef, Phase, PlanEntry, Tool, ToolStatus, TurnUsage,
};

/// Ce qu'il faut retenir d'une notification à l'autre.
#[derive(Default)]
pub struct Translator {
    /// Un message de l'agent est déjà sorti dans ce tour : le suivant commence
    /// un nouveau paragraphe. Codex parle en plusieurs messages (un commentaire,
    /// puis la réponse) que l'interface recolle bout à bout.
    spoke: bool,
    thought: bool,
    /// Combien de fois Codex a réessayé dans ce tour.
    retries: u32,
}

/// Les limites du forfait Codex (`rateLimits` de `account/rateLimits/*`) :
/// `primary` est la fenêtre courte (cinq heures), `secondary` la semaine.
pub fn limits_of(r: &Value) -> Vec<crate::event::Limit> {
    [("primary", "session"), ("secondary", "weekly")]
        .iter()
        .filter_map(|(k, group)| {
            let w = r.get(*k).filter(|w| w.is_object())?;
            Some(crate::event::Limit {
                kind: w
                    .get("windowDurationMins")
                    .and_then(Value::as_u64)
                    .map(|m| format!("{m}min"))
                    .unwrap_or_else(|| k.to_string()),
                group: group.to_string(),
                percent: w.get("usedPercent").and_then(Value::as_f64),
                status: r.get("rateLimitReachedType").and_then(Value::as_str).map(str::to_string),
                resets_at: w.get("resetsAt").and_then(Value::as_i64),
            })
        })
        .collect()
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn status_of(item: &Value) -> Option<ToolStatus> {
    match s(item, "status")? {
        "inProgress" | "in_progress" => Some(ToolStatus::InProgress),
        "completed" => Some(ToolStatus::Completed),
        "failed" | "declined" => Some(ToolStatus::Failed),
        _ => None,
    }
}

fn first_line(text: &str) -> String {
    text.trim().lines().next().unwrap_or("").trim().chars().take(200).collect()
}

fn pretty(v: &Value) -> Option<String> {
    if v.is_null() || v.as_object().is_some_and(|o| o.is_empty()) {
        return None;
    }
    let s = serde_json::to_string_pretty(v).ok()?;
    Some(s.chars().take(4000).collect())
}

/// Les champs qui disent de quoi parle un appel MCP.
fn brief_of(args: &Value) -> Option<String> {
    const TELLING: [&str; 8] = ["path", "file_path", "command", "query", "url", "name", "id", "title"];
    let o = args.as_object()?;
    let pick = TELLING
        .iter()
        .filter_map(|k| o.get(*k))
        .chain(o.values())
        .find_map(|v| v.as_str().filter(|s| !s.trim().is_empty()))?;
    Some(first_line(pick))
}

/// La commande **sans l'enveloppe** du shell : Codex lance
/// `powershell.exe -Command "git push"` ou `bash -lc "…"`, et ce qui compte —
/// pour l'humain comme pour les règles du projet — c'est `git push`. Codex
/// la donne déjà découpée dans `commandActions`.
pub fn inner_command(v: &Value) -> Option<String> {
    let parts: Vec<&str> = v
        .get("commandActions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|a| s(a, "command"))
        .collect();
    if !parts.is_empty() {
        return Some(parts.join(" && "));
    }
    match v.get("command")? {
        Value::String(c) => Some(c.clone()),
        Value::Array(p) => Some(p.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")),
        _ => None,
    }
}

/// Une commande lancée par Codex : ce qu'elle fait d'après lui
/// (`commandActions`), sinon la commande elle-même.
fn command_tool(item: &Value) -> Tool {
    let command = s(item, "command").unwrap_or("");
    let actions: Vec<&Value> = item
        .get("commandActions")
        .and_then(Value::as_array)
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    let kinds: Vec<&str> = actions.iter().filter_map(|a| s(a, "type")).collect();
    let all = |k: &str| !kinds.is_empty() && kinds.iter().all(|x| *x == k);
    let title = if all("read") {
        "Read"
    } else if all("search") {
        "Search"
    } else if all("listFiles") {
        "List"
    } else {
        "Shell"
    };
    // La commande sans l'enveloppe du shell (`bash -lc "…"`, `powershell -Command …`).
    let inner = match actions.as_slice() {
        [one] => s(one, "command").unwrap_or(command),
        _ => command,
    };
    let brief = match title {
        "Read" => actions.first().and_then(|a| s(a, "path").or(s(a, "name"))).map(str::to_string),
        _ => None,
    }
    .unwrap_or_else(|| first_line(inner));
    let mut input = command.to_string();
    if let Some(cwd) = s(item, "cwd") {
        input.push_str(&format!("\n\n(dans {cwd})"));
    }
    Tool {
        id: s(item, "id").unwrap_or("").to_string(),
        title: Some(title.to_string()),
        status: status_of(item),
        brief: Some(brief),
        input: Some(input),
        shell: true,
        ..Default::default()
    }
}

fn file_tool(item: &Value) -> Tool {
    let changes: Vec<&Value> = item
        .get("changes")
        .and_then(Value::as_array)
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    let diffs: Vec<Diff> = changes
        .iter()
        .map(|c| {
            let path = s(c, "path").unwrap_or("").to_string();
            let diff = s(c, "diff").unwrap_or("").to_string();
            match c.pointer("/kind/type").and_then(Value::as_str) {
                // Un ajout : le « diff » est le contenu entier.
                Some("add") => Diff { path, new_text: diff, ..Default::default() },
                Some("delete") => Diff { path, old_text: diff, ..Default::default() },
                _ => Diff { path, patch: Some(diff), ..Default::default() },
            }
        })
        .collect();
    let brief = match diffs.as_slice() {
        [one] => one.path.clone(),
        many => format!("{} fichiers", many.len()),
    };
    Tool {
        id: s(item, "id").unwrap_or("").to_string(),
        title: Some("Edit".into()),
        status: status_of(item),
        brief: Some(brief),
        diffs,
        ..Default::default()
    }
}

fn mcp_tool(item: &Value) -> Tool {
    let server = s(item, "server").unwrap_or("").to_string();
    let tool = s(item, "tool").unwrap_or("").to_string();
    let args = item.get("arguments").cloned().unwrap_or(Value::Null);
    Tool {
        id: s(item, "id").unwrap_or("").to_string(),
        title: Some(tool.clone()),
        status: status_of(item),
        brief: brief_of(&args),
        input: pretty(&args),
        mcp: Some(McpRef { server, tool }),
        ..Default::default()
    }
}

/// Un item, s'il devient un outil.
pub fn tool_of(item: &Value) -> Option<Tool> {
    match s(item, "type")? {
        "commandExecution" => Some(command_tool(item)),
        "fileChange" => Some(file_tool(item)),
        "mcpToolCall" => Some(mcp_tool(item)),
        "dynamicToolCall" => {
            let args = item.get("arguments").cloned().unwrap_or(Value::Null);
            Some(Tool {
                id: s(item, "id")?.to_string(),
                title: s(item, "tool").map(str::to_string),
                status: status_of(item),
                brief: brief_of(&args),
                input: pretty(&args),
                ..Default::default()
            })
        }
        "webSearch" => Some(Tool {
            id: s(item, "id")?.to_string(),
            title: Some("Web search".into()),
            status: status_of(item).or(Some(ToolStatus::InProgress)),
            brief: s(item, "query").map(first_line),
            ..Default::default()
        }),
        "collabAgentToolCall" | "collabToolCall" => Some(Tool {
            id: s(item, "id")?.to_string(),
            title: Some("Agent".into()),
            status: status_of(item),
            brief: s(item, "prompt").map(first_line),
            agent: Some(s(item, "tool").unwrap_or("agent").to_string()),
            ..Default::default()
        }),
        _ => None,
    }
}

fn plan_status(s: &str) -> String {
    match s {
        "inProgress" => "in_progress".into(),
        other => other.to_string(),
    }
}

impl Translator {
    /// Un nouveau tour commence : on oublie le précédent.
    pub fn turn_started(&mut self) {
        self.spoke = false;
        self.thought = false;
        self.retries = 0;
    }

    pub fn notification(&mut self, method: &str, p: &Value) -> Vec<Event> {
        match method {
            "item/agentMessage/delta" => {
                let delta = s(p, "delta").unwrap_or("");
                vec![Event::Text { text: delta.to_string() }]
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                self.thought = true;
                vec![Event::Thought { text: s(p, "delta").unwrap_or("").to_string() }]
            }
            "item/reasoning/summaryPartAdded" if self.thought => {
                vec![Event::Thought { text: "\n\n".into() }]
            }
            "item/started" => {
                let Some(item) = p.get("item") else { return vec![] };
                match s(item, "type") {
                    Some("agentMessage") => {
                        let gap = std::mem::replace(&mut self.spoke, true);
                        if gap {
                            vec![Event::Text { text: "\n\n".into() }]
                        } else {
                            vec![]
                        }
                    }
                    Some("contextCompaction") => {
                        vec![Event::Compaction { state: Phase::Running, reason: None }]
                    }
                    _ => tool_of(item).map(Event::Tool).into_iter().collect(),
                }
            }
            "item/completed" => {
                let Some(item) = p.get("item") else { return vec![] };
                match s(item, "type") {
                    Some("contextCompaction") => {
                        vec![Event::Compaction { state: Phase::Done, reason: None }]
                    }
                    _ => tool_of(item)
                        .map(|mut t| {
                            // Fini sans statut dit : il a fini.
                            t.status.get_or_insert(ToolStatus::Completed);
                            Event::Tool(t)
                        })
                        .into_iter()
                        .collect(),
                }
            }
            "turn/plan/updated" => vec![Event::Plan {
                entries: p
                    .get("plan")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|e| {
                        Some(PlanEntry {
                            text: s(e, "step").filter(|t| !t.is_empty())?.to_string(),
                            status: plan_status(s(e, "status").unwrap_or("pending")),
                        })
                    })
                    .collect(),
            }],
            "account/rateLimits/updated" => {
                vec![Event::Limits { limits: limits_of(p.get("rateLimits").unwrap_or(&Value::Null)) }]
            }
            // Une erreur que Codex va réessayer : le tour attend, il n'est pas
            // mort.
            "error" if p.get("willRetry").and_then(Value::as_bool) == Some(true) => {
                self.retries += 1;
                vec![Event::Retry {
                    attempt: self.retries,
                    reason: p.pointer("/error/message").and_then(Value::as_str).map(str::to_string),
                }]
            }
            "thread/tokenUsage/updated" => {
                let u = p.get("tokenUsage");
                let used = u
                    .and_then(|u| u.pointer("/last/totalTokens"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let size = u
                    .and_then(|u| u.get("modelContextWindow"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                vec![Event::Usage { used, size, cost: None }]
            }
            _ => vec![],
        }
    }
}

/// Le cumul `total` d'un `thread/tokenUsage/updated`, dans notre comptabilité
/// (l'entrée sans ce qui vient du cache).
pub fn usage_total(p: &Value) -> Option<TurnUsage> {
    let t = p.pointer("/tokenUsage/total")?;
    let n = |k: &str| t.get(k).and_then(Value::as_u64).unwrap_or(0);
    let cached = n("cachedInputTokens");
    Some(TurnUsage {
        input: n("inputTokens").saturating_sub(cached),
        output: n("outputTokens"),
        cache_read: cached,
        cache_write: n("cacheWriteInputTokens"),
    })
}

/// Ce qu'un tour a coûté : la différence entre deux cumuls.
pub fn usage_between(before: TurnUsage, after: TurnUsage) -> TurnUsage {
    TurnUsage {
        input: after.input.saturating_sub(before.input),
        output: after.output.saturating_sub(before.output),
        cache_read: after.cache_read.saturating_sub(before.cache_read),
        cache_write: after.cache_write.saturating_sub(before.cache_write),
    }
}

/// Un modèle de `model/list`.
#[derive(Debug, Clone, PartialEq)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub efforts: Vec<ConfigChoice>,
    pub default_effort: Option<String>,
    pub is_default: bool,
}

pub fn models_of(result: &Value) -> Vec<Model> {
    result
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|m| !m.get("hidden").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(|m| {
            let id = s(m, "id").or(s(m, "model"))?.to_string();
            Some(Model {
                name: s(m, "displayName").unwrap_or(&id).to_string(),
                description: s(m, "description").map(str::to_string),
                efforts: m
                    .get("supportedReasoningEfforts")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|e| {
                        let v = s(e, "reasoningEffort").or(e.as_str())?;
                        Some(ConfigChoice {
                            value: v.to_string(),
                            name: v.to_string(),
                            description: s(e, "description").map(str::to_string),
                        })
                    })
                    .collect(),
                default_effort: s(m, "defaultReasoningEffort").map(str::to_string),
                is_default: m.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
                id,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deux_messages_font_deux_paragraphes() {
        let mut t = Translator::default();
        let start = json!({ "item": { "type": "agentMessage", "id": "m" } });
        assert!(t.notification("item/started", &start).is_empty());
        assert_eq!(
            t.notification("item/agentMessage/delta", &json!({ "delta": "a" })),
            vec![Event::Text { text: "a".into() }]
        );
        assert_eq!(t.notification("item/started", &start), vec![Event::Text { text: "\n\n".into() }]);
        t.turn_started();
        assert!(t.notification("item/started", &start).is_empty());
    }

    #[test]
    fn une_lecture_dit_son_fichier() {
        let item = json!({
            "type": "commandExecution", "id": "e1", "status": "inProgress",
            "command": "/bin/bash -lc 'cat package.json'", "cwd": "/w",
            "commandActions": [{ "type": "read", "command": "cat package.json", "name": "package.json", "path": "/w/package.json" }]
        });
        let t = tool_of(&item).unwrap();
        assert_eq!(t.title.as_deref(), Some("Read"));
        assert_eq!(t.brief.as_deref(), Some("/w/package.json"));
        assert!(t.shell);
        assert_eq!(t.status, Some(ToolStatus::InProgress));
    }

    #[test]
    fn une_commande_perd_son_enveloppe() {
        let item = json!({
            "type": "commandExecution", "id": "e2", "status": "completed",
            "command": "/bin/bash -lc \"printf x > f\"",
            "commandActions": [{ "type": "unknown", "command": "printf x > f" }]
        });
        let t = tool_of(&item).unwrap();
        assert_eq!(t.title.as_deref(), Some("Shell"));
        assert_eq!(t.brief.as_deref(), Some("printf x > f"));
        assert_eq!(t.status, Some(ToolStatus::Completed));
    }

    #[test]
    fn les_limites_du_forfait() {
        let l = limits_of(&json!({
            "primary": { "usedPercent": 12.5, "windowDurationMins": 300, "resetsAt": 1797149613 },
            "secondary": { "usedPercent": 3, "windowDurationMins": 10080, "resetsAt": 1797736413 },
            "rateLimitReachedType": null
        }));
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].group, "session");
        assert_eq!(l[0].percent, Some(12.5));
        assert_eq!(l[1].resets_at, Some(1797736413));
    }

    #[test]
    fn la_regle_voit_la_commande_sans_powershell() {
        let p = json!({
            "command": "\"C:\\\\WINDOWS\\\\powershell.exe\" -Command \"git push\"",
            "commandActions": [{ "type": "unknown", "command": "git push" }]
        });
        assert_eq!(inner_command(&p).as_deref(), Some("git push"));
        assert_eq!(inner_command(&json!({ "command": ["git", "status"] })).as_deref(), Some("git status"));
    }

    #[test]
    fn un_ajout_de_fichier_est_un_contenu_entier() {
        let item = json!({
            "type": "fileChange", "id": "f1", "status": "completed",
            "changes": [{ "path": "/w/a.txt", "kind": { "type": "add" }, "diff": "hello\n" }]
        });
        let t = tool_of(&item).unwrap();
        assert_eq!(t.diffs, vec![Diff { path: "/w/a.txt".into(), new_text: "hello\n".into(), ..Default::default() }]);
        assert_eq!(t.brief.as_deref(), Some("/w/a.txt"));
    }

    #[test]
    fn un_outil_mcp_garde_son_serveur() {
        let item = json!({
            "type": "mcpToolCall", "id": "x", "status": "inProgress",
            "server": "better-vibes", "tool": "service_start", "arguments": { "id": "web" }
        });
        let t = tool_of(&item).unwrap();
        assert_eq!(t.mcp, Some(McpRef { server: "better-vibes".into(), tool: "service_start".into() }));
        assert_eq!(t.brief.as_deref(), Some("web"));
    }

    #[test]
    fn le_plan_suit_codex() {
        let mut t = Translator::default();
        let e = t.notification(
            "turn/plan/updated",
            &json!({ "plan": [{ "step": "A", "status": "inProgress" }, { "step": "B", "status": "pending" }] }),
        );
        assert_eq!(
            e,
            vec![Event::Plan {
                entries: vec![
                    PlanEntry { text: "A".into(), status: "in_progress".into() },
                    PlanEntry { text: "B".into(), status: "pending".into() },
                ]
            }]
        );
    }

    #[test]
    fn le_cout_d_un_tour_est_une_difference() {
        let p = |i, c, o| json!({ "tokenUsage": { "total": { "inputTokens": i, "cachedInputTokens": c, "outputTokens": o, "cacheWriteInputTokens": 0 } } });
        let a = usage_total(&p(22438, 22272, 288)).unwrap();
        let b = usage_total(&p(45221, 44544, 315)).unwrap();
        assert_eq!(a.input, 166);
        assert_eq!(usage_between(a, b), TurnUsage { input: 511, output: 27, cache_read: 22272, cache_write: 0 });
    }

    #[test]
    fn les_modeles_et_leurs_efforts() {
        let m = models_of(&json!({ "data": [{
            "id": "gpt-6.3-astra", "displayName": "GPT-6.3-Astra", "isDefault": true,
            "defaultReasoningEffort": "low",
            "supportedReasoningEfforts": [{ "reasoningEffort": "low" }, { "reasoningEffort": "high" }]
        }, { "id": "cache", "hidden": true }] }));
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].name, "GPT-6.3-Astra");
        assert_eq!(m[0].efforts.len(), 2);
        assert_eq!(m[0].default_effort.as_deref(), Some("low"));
    }
}
