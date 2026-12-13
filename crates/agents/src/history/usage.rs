//! Ce que l'outil a dépensé, lu dans les sessions des fournisseurs.
//!
//! **On mesure la machine, jamais la personne** : des jetons et des dollars,
//! pas des messages envoyés. Tout est déjà sur le disque — chaque appel au
//! modèle y porte ses jetons et son modèle —, rien à instrumenter.
//!
//! ## Les quatre origines
//!
//! | origine | ce que c'est | comment on la reconnaît |
//! |---|---|---|
//! | `terminal` | l'agent en ligne de commande, hors de l'atelier | la ligne (Claude) ou l'en-tête (Codex) |
//! | `conversation` | une colonne, un échange avec un humain | + le registre des sessions |
//! | `execution` | le fil `MAIN` : personne ne répond | idem, `kind: work` |
//! | `tool` | les agents jetables (découpage, titre…) | **notre propre registre** (`usage.jsonl`) |
//!
//! **L'origine se lit ligne à ligne chez Claude** : un fil adopté porte les
//! deux, trois mille réponses tapées au terminal puis les nôtres.
//!
//! ## Le prix
//!
//! Une table écrite à la main pour Claude — c'est une dette, payée sciemment :
//! « moins cher » est la thèse du projet, et une thèse ne se vérifie pas dans
//! une unité qu'on ne paie pas. **Un modèle sans prix est compté et nommé,
//! jamais estimé** au tarif du voisin. Codex sur forfait n'a pas de prix à
//! l'unité : ses jetons sont comptés, son coût reste inconnu (`None`, pas 0).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Homes, CLAUDE, CODEX};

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

/// Le cache, en multiple du tarif d'entrée : lire coûte dix fois moins, écrire
/// un quart de plus, le double pour une heure.
const CACHE_READ: f64 = 0.1;
const CACHE_WRITE_5M: f64 = 1.25;
const CACHE_WRITE_1H: f64 = 2.0;

/// Un cumul brut, avant prix.
#[derive(Default, Clone, Copy, Debug, PartialEq)]
pub struct Raw {
    pub messages: u64,
    /// L'entrée **hors cache**.
    pub input: u64,
    pub write_5m: u64,
    pub write_1h: u64,
    pub read: u64,
    pub output: u64,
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
    /// En dollars. `None` quand aucun modèle de ce lot n'a de prix connu : un
    /// zéro se lirait « gratuit ».
    pub cost: Option<f64>,
    /// Ce que les mêmes jetons auraient coûté sans cache.
    pub cost_uncached: Option<f64>,
    /// Au moins un modèle de ce lot n'a pas de prix : les jetons sont justes,
    /// le coût incomplet.
    pub partial: bool,
}

/// Une tranche nommée du total — un modèle, une origine, un usage, un fil.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slice {
    pub name: String,
    /// Le fournisseur, pour les tranches qui en ont un (fils, modèles).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(flatten)]
    pub bucket: Bucket,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub total: Bucket,
    pub by_model: Vec<Slice>,
    pub by_source: Vec<Slice>,
    pub by_tool: Vec<Slice>,
    /// Une entrée par fil, `name` portant son identifiant de session.
    pub by_session: Vec<Slice>,
    /// Le total par fournisseur.
    pub by_provider: Vec<Slice>,
    pub sessions: u64,
    pub sidechains: u64,
    pub unpriced: Vec<String>,
    pub tooling: Tooling,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    /// `search`, `read`, `write`, `run`, `agent`, `other`.
    pub kind: &'static str,
    pub calls: u64,
    pub seeking: u64,
}

/// Comment l'agent a pris ses outils — la recherche faite **avant la première
/// écriture** d'un tour qui a fini par écrire. Un plancher : une recherche
/// lancée au shell compte comme une exécution.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tooling {
    pub turns: u64,
    pub tools: Vec<Tool>,
}

/// La famille d'un outil, écrite à la main pour les deux fournisseurs. Ce qui
/// n'est pas listé est `other` : visible, jamais jeté.
fn kind_of(name: &str) -> &'static str {
    match name {
        "Grep" | "Glob" | "web_search" => "search",
        "Read" | "NotebookRead" | "view_image" => "read",
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" | "apply_patch" => "write",
        "Bash" | "PowerShell" | "BashOutput" | "KillShell" | "KillBash" | "shell" | "local_shell"
        | "exec_command" | "exec" | "write_stdin" | "wait" => "run",
        "Task" | "Agent" | "spawn_agent" => "agent",
        _ => "other",
    }
}

/// Un horodatage RFC 3339 en UTC (`2026-12-13T03:27:22.732Z`), en millisecondes
/// depuis l'époque. Les deux fournisseurs écrivent cette forme ; un décalage
/// horaire (`+02:00`) est appliqué.
pub fn millis(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let num = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, se) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let mut rest = &s[19..];
    let mut ms = 0;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
        rest = &frac[digits.len()..];
        let three: String = digits.chars().chain("000".chars()).take(3).collect();
        ms = three.parse().ok()?;
    }
    let offset = match rest {
        "" | "Z" | "z" => 0,
        tz if tz.len() == 6 && (tz.starts_with('+') || tz.starts_with('-')) => {
            let sign = if tz.starts_with('-') { -1 } else { 1 };
            sign * (tz.get(1..3)?.parse::<i64>().ok()? * 60 + tz.get(4..6)?.parse::<i64>().ok()?)
        }
        _ => return None,
    };
    // Jours depuis l'époque (algorithme de Howard Hinnant).
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + h * 3600 + mi * 60 + se - offset * 60) * 1000) + ms)
}

/// Le cumul d'un fichier, et jusqu'où on l'a lu. **Les fichiers de session ne
/// grandissent qu'à la fin** : on reprend à l'octet où l'on s'était arrêté.
#[derive(Default, Clone)]
struct Scan {
    offset: u64,
    rows: HashMap<Key, Raw>,
    sidechains: u64,
    calls: HashMap<String, u64>,
    seeking: HashMap<String, u64>,
    turns: u64,
    turn: Option<Turn>,
    /// L'origine d'un fichier Codex, lue dans son en-tête.
    origin: Option<&'static str>,
}

#[derive(Default, Clone)]
struct Turn {
    wrote: bool,
    before: HashMap<String, u64>,
}

#[derive(Hash, PartialEq, Eq, Clone, Debug)]
struct Key {
    model: String,
    origin: String,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Scan>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Scan>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Une parole humaine ferme le tour précédent et ouvre le suivant.
fn open_turn(scan: &mut Scan) {
    commit(scan);
    scan.turn = Some(Turn::default());
}

/// Range le tour qui vient de finir, **seulement s'il a écrit**.
fn commit(scan: &mut Scan) {
    let Some(turn) = scan.turn.take() else { return };
    if !turn.wrote {
        return;
    }
    scan.turns += 1;
    for (name, n) in turn.before {
        *scan.seeking.entry(name).or_default() += n;
    }
}

fn called(scan: &mut Scan, name: &str) {
    *scan.calls.entry(name.to_string()).or_default() += 1;
    let Some(turn) = scan.turn.as_mut() else { return };
    if turn.wrote {
        return;
    }
    if kind_of(name) == "write" {
        turn.wrote = true;
        return;
    }
    *turn.before.entry(name.to_string()).or_default() += 1;
}

/// Une ligne de Claude Code.
fn claude_line(line: &str, scan: &mut Scan) {
    // `"user"` avec ses guillemets ne prend pas `"userType"`, que portent
    // toutes les lignes.
    if !line.contains("\"assistant\"") && !line.contains("\"user\"") {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    match v.get("type").and_then(Value::as_str) {
        Some("user") => {
            if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
                return;
            }
            // Les résultats d'outils sont des lignes `user` : pas des tours.
            if let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) {
                if blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
                    return;
                }
            }
            open_turn(scan);
        }
        Some("assistant") => {
            if let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) {
                for b in blocks {
                    if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                        if let Some(name) = b.get("name").and_then(Value::as_str) {
                            called(scan, name);
                        }
                    }
                }
            }
            if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                scan.sidechains += 1;
            }
            let model = v
                .pointer("/message/model")
                .and_then(Value::as_str)
                .unwrap_or("unknown model")
                .to_string();
            let origin = match v.get("entrypoint").and_then(Value::as_str) {
                Some(e) if e.starts_with("sdk") => "sdk",
                _ => "cli",
            }
            .to_string();
            let Some(u) = v.pointer("/message/usage") else { return };
            let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
            let (write_5m, write_1h) = match u.get("cache_creation") {
                Some(c) => (
                    c.get("ephemeral_5m_input_tokens").and_then(Value::as_u64).unwrap_or(0),
                    c.get("ephemeral_1h_input_tokens").and_then(Value::as_u64).unwrap_or(0),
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
        _ => {}
    }
}

/// Une ligne de Codex.
fn codex_line(line: &str, scan: &mut Scan) {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    let p = v.get("payload").cloned().unwrap_or(Value::Null);
    let kind = p.get("type").and_then(Value::as_str).unwrap_or("");
    match v.get("type").and_then(Value::as_str) {
        Some("session_meta") => {
            let originator = p.get("originator").and_then(Value::as_str).unwrap_or("");
            scan.origin = Some(super::codex::origin_of(originator));
        }
        Some("response_item") => match kind {
            "message" if p.get("role").and_then(Value::as_str) == Some("user") => {
                let first = p
                    .get("content")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|c| c.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                // Ce que Codex injecte lui-même n'ouvre pas de tour.
                if !first.trim_start().starts_with('<') {
                    open_turn(scan);
                }
            }
            "function_call" | "custom_tool_call" | "local_shell_call" => {
                let name = p.get("name").and_then(Value::as_str).unwrap_or(match kind {
                    "local_shell_call" => "local_shell",
                    _ => "outil",
                });
                called(scan, name);
            }
            _ => {}
        },
        Some("token_usage_record") => {
            let u = p.get("usage").cloned().unwrap_or(Value::Null);
            let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
            let cached = n("cached_input_tokens");
            let model = p.get("model").and_then(Value::as_str).unwrap_or("unknown model").to_string();
            let origin = scan.origin.unwrap_or("cli").to_string();
            scan.rows.entry(Key { model, origin }).or_default().add(&Raw {
                messages: 1,
                // OpenAI compte le cache **dans** l'entrée ; on le sort, pour
                // la même comptabilité que Claude.
                input: n("input_tokens").saturating_sub(cached),
                write_5m: n("cache_write_input_tokens"),
                write_1h: 0,
                read: cached,
                output: n("output_tokens"),
            });
        }
        _ => {}
    }
}

/// Ajoute au cumul d'un fichier ce qui s'y est écrit depuis la dernière
/// lecture. On ne consomme que des lignes entières : la dernière peut être en
/// cours d'écriture.
fn extend(provider: &str, path: &Path, scan: &mut Scan) {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else { return };
    if file.seek(SeekFrom::Start(scan.offset)).is_err() {
        return;
    }
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return;
    }
    let Some(last) = raw.iter().rposition(|b| *b == b'\n') else {
        // Un fichier d'une seule ligne sans retour final (un test, un fichier
        // tout juste créé) : on le prend s'il se lit en entier.
        if scan.offset == 0 && !raw.is_empty() {
            let text = String::from_utf8_lossy(&raw).to_string();
            for line in text.lines() {
                read_line(provider, line, scan);
            }
            scan.offset = raw.len() as u64;
        }
        return;
    };
    let end = last + 1;
    for line in String::from_utf8_lossy(&raw[..end]).lines() {
        read_line(provider, line, scan);
    }
    scan.offset += end as u64;
}

fn read_line(provider: &str, line: &str, scan: &mut Scan) {
    match provider {
        CODEX => codex_line(line, scan),
        _ => claude_line(line, scan),
    }
}

/// Prix d'un cumul, **modèle par modèle** : additionner avant de tarifer
/// donnerait un prix moyen qui n'est celui de personne.
fn bucket(by_model: &HashMap<String, Raw>) -> Bucket {
    let mut b = Bucket::default();
    let (mut cost, mut uncached, mut priced) = (0.0, 0.0, false);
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
        priced = true;
        const M: f64 = 1_000_000.0;
        cost += (r.input as f64 * p.input
            + r.write_5m as f64 * p.input * CACHE_WRITE_5M
            + r.write_1h as f64 * p.input * CACHE_WRITE_1H
            + r.read as f64 * p.input * CACHE_READ
            + r.output as f64 * p.output)
            / M;
        uncached += ((r.input + r.write_5m + r.write_1h + r.read) as f64 * p.input
            + r.output as f64 * p.output)
            / M;
    }
    if priced {
        b.cost = Some(cost);
        b.cost_uncached = Some(uncached);
    }
    b
}

pub const LEDGER: &str = "usage.jsonl";
const DIR: &str = ".better-vibes";

/// Une ligne du registre des agents jetables.
#[derive(Deserialize, Serialize, Debug, Clone)]
pub struct Entry {
    pub at: String,
    pub label: String,
    pub model: String,
    pub messages: u64,
    pub input: u64,
    pub write_5m: u64,
    pub write_1h: u64,
    pub read: u64,
    pub output: u64,
}

/// Le cumul d'une session jetable, **avant qu'elle soit effacée**, en lignes
/// de registre (une par modèle).
pub fn harvest_lines(provider: &str, session: &Path, label: &str, at: &str) -> Vec<Entry> {
    let mut scan = Scan::default();
    extend(provider, session, &mut scan);
    let mut by_model: HashMap<String, Raw> = HashMap::new();
    for (key, r) in &scan.rows {
        by_model.entry(key.model.clone()).or_default().add(r);
    }
    by_model
        .into_iter()
        .map(|(model, r)| Entry {
            at: at.to_string(),
            label: label.to_string(),
            model,
            messages: r.messages,
            input: r.input,
            write_5m: r.write_5m,
            write_1h: r.write_1h,
            read: r.read,
            output: r.output,
        })
        .collect()
}

/// Ajoute des lignes au registre du projet. Silencieux en cas d'échec : perdre
/// une ligne de comptes est un désagrément, bloquer un découpage une panne.
pub fn append(project: &Path, lines: &[Entry]) {
    if lines.is_empty() {
        return;
    }
    let dir = project.join(DIR);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(LEDGER))
    else {
        return;
    };
    use std::io::Write;
    for e in lines {
        if let Ok(json) = serde_json::to_string(e) {
            let _ = writeln!(file, "{json}");
        }
    }
}

fn ledger(project: &Path) -> HashMap<String, HashMap<String, Raw>> {
    let mut out: HashMap<String, HashMap<String, Raw>> = HashMap::new();
    let Ok(raw) = std::fs::read_to_string(project.join(DIR).join(LEDGER)) else {
        return out;
    };
    for line in raw.lines() {
        let Ok(e) = serde_json::from_str::<Entry>(line) else { continue };
        out.entry(e.label).or_default().entry(e.model).or_default().add(&Raw {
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
    into.entry(name.to_string()).or_default().entry(model.to_string()).or_default().add(r);
}

/// Les tranches, la plus chère d'abord ; à coût égal (ou inconnu), la plus
/// lourde en messages.
fn slices(from: Sliced, provider: &HashMap<String, String>) -> Vec<Slice> {
    let mut out: Vec<Slice> = from
        .into_iter()
        .map(|(name, models)| Slice {
            provider: provider.get(&name).cloned(),
            name,
            bucket: bucket(&models),
        })
        .collect();
    out.sort_by(|a, b| {
        b.bucket
            .cost
            .unwrap_or(0.0)
            .partial_cmp(&a.bucket.cost.unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.bucket.messages.cmp(&a.bucket.messages))
    });
    out
}

/// Le décompte d'un projet, les deux fournisseurs réunis.
///
/// `kinds` : ce que chaque session ouverte par nous servait (`work` →
/// `execution`, le reste `conversation`), par identifiant.
pub fn collect(homes: &Homes, root: &Path, kinds: &HashMap<String, String>) -> Usage {
    let mut out = Usage::default();
    let mut files: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(h) = &homes.claude {
        files.extend(super::claude::files(h, root).into_iter().map(|p| (CLAUDE, p)));
    }
    if let Some(h) = &homes.codex {
        files.extend(super::codex::files_of(h, root).into_iter().map(|(p, _)| (CODEX, p)));
    }

    let mut total: HashMap<String, Raw> = HashMap::new();
    let (mut models, mut sources, mut fils, mut providers) =
        (Sliced::new(), Sliced::new(), Sliced::new(), Sliced::new());
    let mut provider_of: HashMap<String, String> = HashMap::new();
    let mut unpriced: Vec<String> = Vec::new();
    let mut calls: HashMap<String, u64> = HashMap::new();
    let mut seeking: HashMap<String, u64> = HashMap::new();

    // Le verrou est tenu tout le parcours : c'est le cache privé de cette
    // lecture, et deux ouvertures simultanées doivent se suivre plutôt que lire
    // deux fois les mêmes octets.
    let mut cache = cache().lock().unwrap_or_else(|p| p.into_inner());
    for (provider, path) in files {
        let len = path.metadata().map(|m| m.len()).unwrap_or(0);
        let scan = cache.entry(path.clone()).or_default();
        if len < scan.offset {
            *scan = Scan::default();
        }
        if len > scan.offset {
            extend(provider, &path, scan);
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

        let id = match provider {
            CODEX => super::codex::id_of(&path),
            _ => path.file_stem().map(|s| s.to_string_lossy().to_string()),
        };
        let ours = match id.as_deref().and_then(|i| kinds.get(i)).map(String::as_str) {
            Some("work") => "execution",
            _ => "conversation",
        };
        if let Some(id) = &id {
            provider_of.insert(id.clone(), provider.to_string());
        }

        for (key, r) in &scan.rows {
            if price_of(&key.model).is_none() && !unpriced.contains(&key.model) {
                unpriced.push(key.model.clone());
            }
            let source = if key.origin == "sdk" { ours } else { "terminal" };
            total.entry(key.model.clone()).or_default().add(r);
            push(&mut models, &key.model, &key.model, r);
            provider_of.insert(key.model.clone(), provider.to_string());
            push(&mut sources, source, &key.model, r);
            push(&mut providers, provider, &key.model, r);
            if let Some(id) = id.as_deref() {
                push(&mut fils, id, &key.model, r);
            }
        }
    }
    drop(cache);

    // Les agents jetables, dont les fichiers n'existent plus.
    let tools = ledger(root);
    for models_of in tools.values() {
        for (model, r) in models_of {
            if price_of(model).is_none() && !unpriced.contains(model) {
                unpriced.push(model.clone());
            }
            let provider = if model.starts_with("claude-") { CLAUDE } else { CODEX };
            total.entry(model.clone()).or_default().add(r);
            push(&mut models, model, model, r);
            push(&mut sources, "tool", model, r);
            push(&mut providers, provider, model, r);
        }
    }

    out.tooling.tools = calls
        .into_iter()
        .map(|(name, calls)| Tool {
            kind: kind_of(&name),
            seeking: seeking.get(&name).copied().unwrap_or(0),
            name,
            calls,
        })
        .collect();
    out.tooling.tools.sort_by(|a, b| b.calls.cmp(&a.calls).then_with(|| a.name.cmp(&b.name)));

    let none = HashMap::new();
    out.total = bucket(&total);
    out.by_model = slices(models, &provider_of);
    out.by_source = slices(sources, &none);
    out.by_tool = slices(tools, &none);
    out.by_session = slices(fils, &provider_of);
    out.by_provider = slices(providers, &none);
    unpriced.sort();
    out.unpriced = unpriced;
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn un_horodatage_se_lit_en_millisecondes() {
        assert_eq!(millis("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(millis("1970-01-02T00:00:01.5Z"), Some(86_401_500));
        assert_eq!(millis("2026-12-13T03:27:22.732Z"), Some(1_797_132_442_732));
        assert_eq!(millis("2026-12-13T05:27:22.732+02:00"), Some(1_797_132_442_732));
        assert_eq!(millis("pas une date"), None);
    }

    #[test]
    fn codex_compte_ses_jetons_sans_prix() {
        let dir = std::env::temp_dir().join(format!("bv-usage-codex-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("rollout.jsonl");
        let lines = [
            r#"{"type":"session_meta","payload":{"id":"x","cwd":"C:\\w","originator":"better-vibes"}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context/>"}]}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"crée a.txt"}]}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{}"}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call","name":"apply_patch","arguments":"{}"}}"#,
            r#"{"type":"token_usage_record","payload":{"model":"gpt-6-luna","usage":{"input_tokens":13298,"cached_input_tokens":13000,"cache_write_input_tokens":0,"output_tokens":5,"total_tokens":13303}}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"merci"}]}}"#,
        ];
        std::fs::write(&f, lines.join("\n") + "\n").unwrap();
        let mut scan = Scan::default();
        extend(CODEX, &f, &mut scan);
        let row = scan.rows.get(&Key { model: "gpt-6-luna".into(), origin: "sdk".into() }).unwrap();
        assert_eq!((row.input, row.read, row.output, row.messages), (298, 13000, 5, 1));
        // Le tour a écrit : la commande d'avant compte comme recherche.
        assert_eq!(scan.turns, 1);
        assert_eq!(scan.seeking.get("exec_command"), Some(&1));

        let mut m = HashMap::new();
        m.insert("gpt-6-luna".to_string(), *row);
        let b = bucket(&m);
        assert_eq!(b.cost, None, "un forfait n'est pas gratuit, il est sans prix");
        assert!(b.partial);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_garde_son_prix_et_son_origine_par_ligne() {
        let dir = std::env::temp_dir().join(format!("bv-usage-claude-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("s.jsonl");
        let lines = [
            r#"{"type":"user","message":{"content":"salut"}}"#,
            r#"{"type":"assistant","entrypoint":"cli","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":1000000,"output_tokens":0}}}"#,
            r#"{"type":"assistant","entrypoint":"sdk-ts","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":0,"output_tokens":1000000}}}"#,
        ];
        std::fs::write(&f, lines.join("\n") + "\n").unwrap();
        let mut scan = Scan::default();
        extend(CLAUDE, &f, &mut scan);
        assert_eq!(scan.rows.len(), 2);
        let mut m = HashMap::new();
        for r in scan.rows.values() {
            m.entry("claude-haiku-4-5".to_string()).or_insert_with(Raw::default).add(r);
        }
        let b = bucket(&m);
        assert_eq!(b.cost, Some(6.0));
        assert!(!b.partial);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
