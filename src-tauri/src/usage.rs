//! What the tool spent.
//!
//! **We measure the machine, never the person.** Charter §4 forbids counting
//! activity — messages sent, tasks launched, agents busy — because a tool that
//! congratulates you for launching a lot trains you to launch a lot. This
//! module counts none of that: it counts tokens and dollars, which are
//! properties of the tool and not anyone's performance. And it exists because
//! the thesis “better for less” is a checkable claim, which §9 asks us to
//! **measure rather than assume**.
//!
//! The main source is Claude Code's storage, as for `sessions`: we read it, we
//! never write to it. Every agent line carries its `usage` and its model — so
//! there is nothing to instrument, everything is already on disk, including for
//! sessions held in the terminal before this tool existed.
//!
//! ## The four origins
//!
//! A token doesn't mean the same thing depending on who asked for it, and the
//! distinction isn't read in the same place for each:
//!
//! | origin | what it is | how we recognise it |
//! |---|---|---|
//! | `terminal` | Claude Code on the command line, outside this tool | the **line**'s `entrypoint` |
//! | `conversation` | a column — an exchange with a human on the other side | `entrypoint` + the session registry |
//! | `execution` | the `MAIN` thread — task resolution, a session, a question on a log; nobody answers | same, `kind: work` |
//! | `tool` | throwaway agents: breakdown, titling, service analysis, commit grouping, capture resolution | **our own registry** (see below) |
//!
//! **Origin is read line by line, never file by file.** A thread adopted from
//! the resume picker holds both: three thousand answers typed in the terminal,
//! then ours after them. Attributing the whole file to its current owner made
//! `conversation` carry a thousand dollars of work that didn't come from it.
//!
//! ## Why throwaway agents need a registry of their own
//!
//! `acp::oneshot` **erases its session file** on the way out, so a one-off
//! analysis doesn't pollute the list of things we offer to resume. That's
//! right, and it made their cost permanently invisible: we were deleting the
//! evidence. Yet those are precisely the spends nobody ever watches go by,
//! since they have no interlocutor.
//!
//! So we harvest **before** erasing, into `.better-vibes/usage.jsonl` —
//! append-only, one line per throwaway agent, with what it was for.
//!
//! **That file is git-ignored**, unlike the rest of `.better-vibes/`. The three
//! other origins are read from Claude Code's storage, which doesn't travel with
//! the repository; versioned, the ledger would be the only one that does, and
//! after a clone the note would show everyone's throwaway agents and nothing
//! else — a partial total that reads as a total. It is a machine's spend, like
//! `conversations.json` is a machine's open tabs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use crate::projects::SharedStore;
use crate::held::held;

/// Prices per million tokens, in dollars.
///
/// A hard-coded table is a debt: prices change without warning us. We pay it
/// knowingly rather than show raw tokens — “less expensive” is the project's
/// thesis, and a thesis can't be checked in a unit you don't pay in.
///
/// A model missing from here is **counted and named**, never estimated at the
/// neighbour's rate: a wrong number costs more than a missing one, because you
/// don't know it's wrong.
struct Price {
    input: f64,
    output: f64,
}

fn price_of(model: &str) -> Option<Price> {
    let p = |input, output| Some(Price { input, output });
    match model {
        m if m.starts_with("claude-fable-") || m.starts_with("claude-mythos-") => p(10.0, 50.0),
        m if m.starts_with("claude-opus-") => p(5.0, 25.0),
        m if m.starts_with("claude-sonnet-") => p(3.0, 15.0),
        m if m.starts_with("claude-haiku-") => p(1.0, 5.0),
        _ => None,
    }
}

/// What the cache costs, as a multiple of the model's input rate.
///
/// Reading is ten times cheaper than fresh input; writing costs a quarter more,
/// and double if you want it to last an hour. That's the whole economics of the
/// system, in three numbers.
const CACHE_READ: f64 = 0.1;
const CACHE_WRITE_5M: f64 = 1.25;
const CACHE_WRITE_1H: f64 = 2.0;

/// A raw running total, before pricing. Distinguishing the two cache durations
/// isn't cosmetic: they don't cost the same.
#[derive(Default, Clone, Copy)]
struct Raw {
    messages: u64,
    input: u64,
    write_5m: u64,
    write_1h: u64,
    read: u64,
    output: u64,
}

impl Raw {
    fn add(&mut self, o: &Raw) {
        self.messages += o.messages;
        self.input += o.input;
        self.write_5m += o.write_5m;
        self.write_1h += o.write_1h;
        self.read += o.read;
        self.output += o.output;
    }
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub messages: u64,
    pub input: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub output: u64,
    /// In dollars.
    pub cost: f64,
    /// What those same tokens would have cost without cache — all fresh input.
    /// It's the only number that says what the cache earns, and it's the reason
    /// this screen exists.
    pub cost_uncached: f64,
    /// True if at least one model in this batch has no known price: the tokens
    /// are right, the cost is incomplete, and that has to be said.
    pub partial: bool,
}

/// A named slice of the total — a model, an origin, a use.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slice {
    pub name: String,
    #[serde(flatten)]
    pub bucket: Bucket,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub total: Bucket,
    pub by_model: Vec<Slice>,
    /// Who asked for these tokens: `terminal`, `conversation`, `execution`,
    /// `tool`. One breakdown rather than two that overlap — origin and use are
    /// the same question asked twice.
    pub by_source: Vec<Slice>,
    /// What the throwaway agents were for, function by function. It's the only
    /// spend nobody ever watches go by: it has no interlocutor and nothing
    /// announces it.
    pub by_tool: Vec<Slice>,
    /// One entry per thread, `name` carrying its session id. What it cost can't
    /// be derived from any other breakdown: it's the only one that answers
    /// “which of my conversations cost that”.
    ///
    /// Throwaway agents aren't in it — their files no longer exist, and it's the
    /// §4 registry that carries them.
    pub by_session: Vec<Slice>,
    pub sessions: u64,
    /// Messages produced by subagents.
    pub sidechains: u64,
    /// The models whose price we don't know. Named, never guessed.
    pub unpriced: Vec<String>,
    /// What the agent reached for, and how much of it was spent finding rather
    /// than doing.
    pub tooling: Tooling,
}

/// What one tool was used for.
///
/// `kind` is data, not wording: Rust groups, the client names. A tool we don't
/// know the family of comes out as `other` rather than disappearing — a new
/// tool must show up on screen, not be silently dropped.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    /// `search`, `read`, `write`, `run`, `agent`, `other`.
    pub kind: &'static str,
    pub calls: u64,
    /// Of those calls, the ones made **before the turn's first write**, and only
    /// in turns that did end up writing. See `Tooling::turns`.
    pub seeking: u64,
}

/// How the agent reached for its tools.
///
/// **This measures the machine, not the person** (§4): nobody's activity is in
/// here — a human turn is a denominator, never a total to admire, and there is
/// no series, no day, no comparison with last week.
///
/// It exists for one checkable claim: *knowing where things are is cheaper than
/// looking for them*. Hence `seeking`, which isolates the searching done before
/// the first write of a turn that did write. A turn that only answers a
/// question searches legitimately and is not counted — otherwise a conversation
/// would read as groping.
///
/// **What it cannot see, and it matters**: a search run through the shell
/// (`grep`, `rg`, `findstr` under `Bash`) is counted as a run, not a search. The
/// figure is therefore a floor, and the screen says so.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tooling {
    /// Turns that ended in a write — the denominator of `seeking`, and the only
    /// count of human turns kept: the ones where searching had a destination.
    pub turns: u64,
    /// Every tool, most used first.
    pub tools: Vec<Tool>,
}

/// The family a tool belongs to.
///
/// Written by hand rather than guessed from the name: `Edit` and `NotebookEdit`
/// write, `Bash` may do anything, and an MCP tool is named by its server. What
/// isn't listed is `other` — visible, uncategorised, never dropped.
fn kind_of(name: &str) -> &'static str {
    match name {
        "Grep" | "Glob" => "search",
        "Read" | "NotebookRead" => "read",
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => "write",
        "Bash" | "PowerShell" | "BashOutput" | "KillShell" | "KillBash" => "run",
        "Task" | "Agent" => "agent",
        _ => "other",
    }
}

/// A file's running total, and how far we've read it.
///
/// **Session files only ever grow at the end.** That's what makes the cache
/// honest: we pick up at the byte where we stopped, and reopening the screen
/// doesn't re-read the twenty-eight megabytes already counted. If the file has
/// shrunk, it has been replaced — we start over rather than add up two
/// different lives.
#[derive(Default, Clone)]
struct Scan {
    offset: u64,
    rows: HashMap<Key, Raw>,
    sidechains: u64,
    /// Every tool call of the file, by name. Committed as it goes: it needs no
    /// turn to be true.
    calls: HashMap<String, u64>,
    /// The searching that had a destination, by tool name. Only committed once
    /// the turn is known to have written — hence the buffer below.
    seeking: HashMap<String, u64>,
    /// Turns that ended in a write.
    turns: u64,
    /// The turn being read. `None` before the first human line: an adopted file
    /// may open in the middle of an exchange, and attributing those calls to a
    /// turn we never saw start would invent a denominator.
    ///
    /// It survives between two incremental reads, because a turn straddles the
    /// end of the file: it is committed when the *next* human line arrives, so
    /// the turn in progress is missing from the count until it is over. That is
    /// the honest behaviour — it isn't finished, so we don't know yet whether it
    /// was seeking.
    turn: Option<Turn>,
}

#[derive(Default, Clone)]
struct Turn {
    wrote: bool,
    before: HashMap<String, u64>,
}

#[derive(Hash, PartialEq, Eq, Clone)]
struct Key {
    model: String,
    origin: String,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Scan>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Scan>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// A human line, which closes the previous turn and opens the next.
///
/// **Tool results are `user` lines too**, and they are the overwhelming
/// majority — one per call. Taking them for turns would cut a turn at every
/// search and leave nothing to measure. A real turn is the one that carries no
/// `tool_result`; `isMeta` lines, which the harness injects, are not turns
/// either.
fn human_turn(v: &serde_json::Value, scan: &mut Scan) {
    if v.get("isMeta").and_then(serde_json::Value::as_bool) == Some(true) {
        return;
    }
    if let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) {
        if blocks
            .iter()
            .any(|b| b.get("type").and_then(serde_json::Value::as_str) == Some("tool_result"))
        {
            return;
        }
    }
    commit(scan);
    scan.turn = Some(Turn::default());
}

/// Files the turn that just ended, and only if it wrote.
///
/// A turn that answers a question searches for a reason, and counting it would
/// make an exchange read as groping. The claim under test is about the searching
/// that precedes an edit — nothing else.
fn commit(scan: &mut Scan) {
    let Some(turn) = scan.turn.take() else {
        return;
    };
    if !turn.wrote {
        return;
    }
    scan.turns += 1;
    for (name, n) in turn.before {
        *scan.seeking.entry(name).or_default() += n;
    }
}

/// The tool calls of one agent line.
fn tools_of(v: &serde_json::Value, scan: &mut Scan) {
    let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else {
        return;
    };
    for b in blocks {
        if b.get("type").and_then(serde_json::Value::as_str) != Some("tool_use") {
            continue;
        }
        let Some(name) = b.get("name").and_then(serde_json::Value::as_str) else {
            continue;
        };
        *scan.calls.entry(name.to_string()).or_default() += 1;

        let Some(turn) = scan.turn.as_mut() else {
            continue;
        };
        if turn.wrote {
            continue;
        }
        // The write itself isn't buffered: it's the boundary, not a reach for
        // information. Everything before it is, whatever its family — reading a
        // file you never touch is looking for something too.
        if kind_of(name) == "write" {
            turn.wrote = true;
            continue;
        }
        *turn.before.entry(name.to_string()).or_default() += 1;
    }
}

/// Extends a file's running total with what has been added since the last
/// read.
/// lecture.
fn extend(path: &Path, scan: &mut Scan) {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return;
    };
    if file.seek(SeekFrom::Start(scan.offset)).is_err() {
        return;
    }
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return;
    }

    // We only consume whole lines: the file may be being written and the last
    // one would be truncated. What we leave behind will be re-read next time —
    // that's the price of a correct count.
    let Some(last) = raw.iter().rposition(|b| *b == b'\n') else {
        return;
    };
    let end = last + 1;

    for line in String::from_utf8_lossy(&raw[..end]).lines() {
        // The agent's lines carry usage, the human's cut the turns. The
        // substring test avoids deserialising megabytes of messages and tool
        // results for nothing: a false positive costs one useless parse, never a
        // wrong number — the type is rechecked afterwards.
        //
        // `"user"` with its quotes doesn't match `"userType"`, which every line
        // carries: after `user` comes a `T`, not a quote.
        if !line.contains("\"assistant\"") && !line.contains("\"user\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if v.get("type").and_then(serde_json::Value::as_str) == Some("user") {
            human_turn(&v, scan);
            continue;
        }
        if v.get("type").and_then(serde_json::Value::as_str) != Some("assistant") {
            continue;
        }
        tools_of(&v, scan);
        if v.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true) {
            scan.sidechains += 1;
        }

        let model = v
            .pointer("/message/model")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown model")
            .to_string();

        // Same rule as the session list: `sdk` is what we launch, everything
        // else comes from the terminal. **Per line**: an adopted thread carries
        // both, and the file doesn't settle it.
        let origin = match v.get("entrypoint").and_then(serde_json::Value::as_str) {
            Some(e) if e.starts_with("sdk") => "sdk",
            _ => "cli",
        }
        .to_string();

        let Some(u) = v.pointer("/message/usage") else {
            continue;
        };
        let n = |k: &str| u.get(k).and_then(serde_json::Value::as_u64).unwrap_or(0);

        // The breakdown of the two durations when it's there, the total at the
        // short rate otherwise: underestimating a spend is less bad than
        // inventing one.
        let (write_5m, write_1h) = match u.get("cache_creation") {
            Some(c) => (
                c.get("ephemeral_5m_input_tokens")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0),
                c.get("ephemeral_1h_input_tokens")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0),
            ),
            None => (n("cache_creation_input_tokens"), 0),
        };

        scan.rows.entry(Key { model, origin }).or_default().add(&Raw {
            messages: 1,
            input: n("input_tokens"),
            write_5m,
            write_1h,
            read: n("cache_read_input_tokens"),
            output: n("output_tokens"),
        });
    }

    scan.offset += end as u64;
}

/// Prices a running total. The computation is done **per model**: adding them
/// up before pricing them would give an average price that is nobody's.
fn bucket(by_model: &HashMap<String, Raw>) -> Bucket {
    let mut b = Bucket::default();
    for (model, r) in by_model {
        b.messages += r.messages;
        b.input += r.input;
        b.cache_write += r.write_5m + r.write_1h;
        b.cache_read += r.read;
        b.output += r.output;

        let Some(p) = price_of(model) else {
            b.partial = true;
            continue;
        };
        const M: f64 = 1_000_000.0;
        b.cost += (r.input as f64 * p.input
            + r.write_5m as f64 * p.input * CACHE_WRITE_5M
            + r.write_1h as f64 * p.input * CACHE_WRITE_1H
            + r.read as f64 * p.input * CACHE_READ
            + r.output as f64 * p.output)
            / M;
        b.cost_uncached += ((r.input + r.write_5m + r.write_1h + r.read) as f64 * p.input
            + r.output as f64 * p.output)
            / M;
    }
    b
}

const DIR: &str = ".better-vibes";
const LEDGER: &str = "usage.jsonl";

/// One line of the throwaway-agent registry.
#[derive(serde::Deserialize, Serialize)]
struct Entry {
    at: String,
    /// What it was for — “breakdown”, “title”… The word is written by the
    /// caller, who is the only one who knows it.
    label: String,
    model: String,
    messages: u64,
    input: u64,
    write_5m: u64,
    write_1h: u64,
    read: u64,
    output: u64,
}

/// Harvests a throwaway session's usage **before** it is erased, and adds it to
/// the project's registry.
///
/// Called by `acp::oneshot`, the only one that knows a file is about to
/// disappear. Every failure is silent: losing one accounting line is an
/// annoyance, preventing a task breakdown would be a failure.
pub fn harvest(cwd: &Path, label: &str, session: &Path) {
    let mut scan = Scan::default();
    extend(session, &mut scan);
    if scan.rows.is_empty() {
        return;
    }

    // The count is per model: a throwaway session doesn't change model along the
    // way, but nothing forces us to assume that.
    let mut by_model: HashMap<String, Raw> = HashMap::new();
    for (key, r) in &scan.rows {
        by_model.entry(key.model.clone()).or_default().add(r);
    }

    let dir = cwd.join(DIR);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LEDGER))
    else {
        return;
    };

    use std::io::Write;
    let at = crate::tasks::now_stamp();
    for (model, r) in by_model {
        let line = Entry {
            at: at.clone(),
            label: label.to_string(),
            model,
            messages: r.messages,
            input: r.input,
            write_5m: r.write_5m,
            write_1h: r.write_1h,
            read: r.read,
            output: r.output,
        };
        if let Ok(json) = serde_json::to_string(&line) {
            let _ = writeln!(file, "{json}");
        }
    }
}

/// The registry, re-read. Returned by label: that's what answers “which of our
/// internal functions costs the most”.
fn ledger(cwd: &Path) -> HashMap<String, HashMap<String, Raw>> {
    let mut out: HashMap<String, HashMap<String, Raw>> = HashMap::new();
    let Ok(raw) = std::fs::read_to_string(cwd.join(DIR).join(LEDGER)) else {
        return out;
    };
    for line in raw.lines() {
        let Ok(e) = serde_json::from_str::<Entry>(line) else {
            continue;
        };
        out.entry(e.label)
            .or_default()
            .entry(e.model)
            .or_default()
            .add(&Raw {
                messages: e.messages,
                input: e.input,
                write_5m: e.write_5m,
                write_1h: e.write_1h,
                read: e.read,
                output: e.output,
            });
    }
    out
}

type Sliced = HashMap<String, HashMap<String, Raw>>;

fn push(into: &mut Sliced, name: &str, model: &str, r: &Raw) {
    into.entry(name.to_string())
        .or_default()
        .entry(model.to_string())
        .or_default()
        .add(r);
}

/// The slices, most expensive first. A list sorted by cost reads; a list sorted
/// by name has to be deciphered.
fn slices(from: Sliced) -> Vec<Slice> {
    let mut out: Vec<Slice> = from
        .into_iter()
        .map(|(name, models)| Slice {
            name,
            bucket: bucket(&models),
        })
        .collect();
    out.sort_by(|a, b| {
        b.bucket
            .cost
            .partial_cmp(&a.bucket.cost)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.bucket.messages.cmp(&a.bucket.messages))
    });
    out
}

fn collect(root: &Path, kinds: &HashMap<String, String>) -> Usage {
    let mut out = Usage::default();
    let Some(projects) = crate::sessions::home().map(|h| h.join(".claude").join("projects")) else {
        return out;
    };
    let Ok(dirs) = std::fs::read_dir(&projects) else {
        return out;
    };

    // Subfolders count, exactly as for the session list: a thread launched from
    // `app/` belongs to the project just as much.
    let prefix = crate::sessions::encode(root);
    let files: Vec<PathBuf> = dirs
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .is_some_and(|n| n == prefix || n.starts_with(&format!("{prefix}-")))
        })
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.filter_map(Result::ok).map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect();

    let mut total: HashMap<String, Raw> = HashMap::new();
    let (mut models, mut sources, mut fils) =
        (Sliced::new(), Sliced::new(), Sliced::new());
    let mut unpriced: Vec<String> = Vec::new();
    let mut calls: HashMap<String, u64> = HashMap::new();
    let mut seeking: HashMap<String, u64> = HashMap::new();

    // The lock is held for the whole walk, which §10 normally forbids. It's
    // tenable here because **nothing else takes it**: this isn't a shared
    // resource but this read's private cache, and two simultaneous openings of
    // the screen should precisely serialise rather than scan the same bytes
    // twice. The main thread waits for nothing — we're inside `spawn_blocking`.
    let mut cache = held(&cache());
    for path in files {
        let len = path.metadata().map(|m| m.len()).unwrap_or(0);
        let scan = cache.entry(path.clone()).or_default();
        // A file shorter than at the last read is no longer the same file.
        if len < scan.offset {
            *scan = Scan::default();
        }
        if len > scan.offset {
            extend(&path, scan);
        }

        out.sessions += 1;
        out.sidechains += scan.sidechains;
        out.tooling.turns += scan.turns;
        for (name, n) in &scan.calls {
            *calls.entry(name.clone()).or_default() += n;
        }
        for (name, n) in &scan.seeking {
            *seeking.entry(name.clone()).or_default() += n;
        }

        // What **our** share of this thread was for. The registry only knows the
        // sessions we opened; by default it's an exchange, because the old entry
        // form didn't yet say its use.
        let id = path.file_stem().map(|s| s.to_string_lossy().to_string());
        let ours = match id.as_deref().and_then(|i| kinds.get(i)).map(String::as_str) {
            Some("work") => "execution",
            _ => "conversation",
        };

        for (key, r) in &scan.rows {
            if price_of(&key.model).is_none() && !unpriced.contains(&key.model) {
                unpriced.push(key.model.clone());
            }
            // The file doesn't settle it: the line does. An adopted thread
            // attributes its terminal lines to the terminal, and ours to us.
            let source = if key.origin == "sdk" { ours } else { "terminal" };
            total.entry(key.model.clone()).or_default().add(r);
            push(&mut models, &key.model, &key.model, r);
            push(&mut sources, source, &key.model, r);
            if let Some(id) = id.as_deref() {
                push(&mut fils, id, &key.model, r);
            }
        }
    }
    drop(cache);

    // The throwaway agents, whose session files no longer exist.
    let tools = ledger(root);
    for models_of in tools.values() {
        for (model, r) in models_of {
            if price_of(model).is_none() && !unpriced.contains(model) {
                unpriced.push(model.clone());
            }
            total.entry(model.clone()).or_default().add(r);
            push(&mut models, model, model, r);
            push(&mut sources, "tool", model, r);
        }
    }

    // Most used first, like every other list here: sorted by name it would have
    // to be deciphered, sorted by weight it reads itself.
    out.tooling.tools = calls
        .into_iter()
        .map(|(name, calls)| Tool {
            kind: kind_of(&name),
            seeking: seeking.get(&name).copied().unwrap_or(0),
            name,
            calls,
        })
        .collect();
    out.tooling
        .tools
        .sort_by(|a, b| b.calls.cmp(&a.calls).then_with(|| a.name.cmp(&b.name)));

    out.total = bucket(&total);
    out.by_model = slices(models);
    out.by_source = slices(sources);
    out.by_tool = slices(tools);
    out.by_session = slices(fils);
    unpriced.sort();
    out.unpriced = unpriced;
    out
}

/// **`async` is mandatory.** A synchronous command runs on the main thread,
/// which is the window's event loop: walking tens of megabytes there would
/// freeze the whole interface. That's the §10 trap, and it has already been
/// paid for four times.
#[tauri::command]
pub async fn usage_read(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Usage, String> {
    let Some(root) = held(&store).get(&project_id).map(|p| p.path) else {
        return Ok(Usage::default());
    };
    let kinds = crate::acp::session_kinds(&app);
    tauri::async_runtime::spawn_blocking(move || collect(&root, &kinds))
        .await
        .map_err(|e| format!("reading usage was interrupted: {e}"))
}
