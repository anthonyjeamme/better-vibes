//! La fiche d'un agent autonome, ses sources, et l'accord de l'humain.
//!
//! `.better-vibes/agents/<nom>.md` : un en-tête court, puis les instructions en
//! texte libre. `.better-vibes/sources.json` : les adresses surveillées. Les
//! deux sont dans le dépôt, écrits par Claude à la demande de l'humain.
//!
//! **Écrite n'est pas acceptée.** Un agent part seul : ce qu'il a le droit de
//! faire se valide avant. L'accord porte sur une **empreinte** — la fiche, les
//! adresses de ses sources et ses serveurs MCP —, gardée hors du dépôt
//! (`agent-approvals.json`). Un mot de changé, et il ne part plus. Les adresses
//! en font partie : la clé leur est envoyée.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::held::held;
use crate::layout::Layout;
use crate::mcpconf::Server;
use crate::projects::SharedStore;

pub const DIR: &str = ".better-vibes/agents";
const SOURCES: &str = ".better-vibes/sources.json";

#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    /// Le nom du fichier, sans `.md`.
    pub id: String,
    pub name: String,
    /// Vide : le modèle par défaut.
    pub model: String,
    pub sources: Vec<String>,
    pub tools: Vec<String>,
    pub max_parallel: usize,
    pub max_per_day: usize,
    pub enabled: bool,
    pub instructions: String,
    /// Le fichier entier, tel qu'il est écrit.
    pub raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub name: String,
    /// Sans `/inbox` ni `/claim`, qu'on ajoute.
    pub url: String,
    /// Le nom de la clé dans le coffre. Jamais sa valeur.
    pub key: String,
    #[serde(default = "five")]
    pub every_minutes: u64,
}

fn five() -> u64 {
    5
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceDoc {
    #[serde(default)]
    sources: Vec<Source>,
}

/// Lettres, chiffres, tirets : ça devient un nom de fichier et un nom de clé.
pub fn plain(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn list(v: &str) -> Vec<String> {
    v.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(|s| s.trim().trim_matches(['"', '\'']).to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// **Une clé inconnue est refusée**, pas ignorée : `tool:` pour `tools:` ferait
/// un agent qui n'a pas les droits qu'on croit lire.
pub fn parse(id: &str, raw: &str) -> Result<Card, String> {
    if !plain(id) {
        return Err(format!("« {id} » : un nom de fiche n'a que des minuscules, des chiffres et des tirets"));
    }
    let text = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let (head, body) = text
        .strip_prefix("---\n")
        .and_then(|r| r.split_once("\n---\n"))
        .ok_or("l'en-tête entre deux lignes `---` manque")?;
    let mut c = Card {
        id: id.into(),
        name: String::new(),
        model: String::new(),
        sources: vec![],
        tools: vec![],
        max_parallel: 2,
        max_per_day: 30,
        enabled: false,
        instructions: body.trim().into(),
        raw: text.clone(),
    };
    for l in head.lines().filter(|l| !l.trim().is_empty()) {
        let (k, v) = l.split_once(':').ok_or(format!("ligne illisible : {l}"))?;
        let v = v.trim();
        let count = || {
            v.parse::<usize>().ok().filter(|n| (1..=200).contains(n)).ok_or(format!("{k} : un nombre de 1 à 200"))
        };
        match k.trim() {
            "name" => c.name = v.trim_matches('"').into(),
            "model" => c.model = v.trim_matches('"').into(),
            "sources" => c.sources = list(v),
            "tools" => c.tools = list(v),
            "maxParallel" => c.max_parallel = count()?,
            "maxPerDay" => c.max_per_day = count()?,
            "enabled" => {
                c.enabled = match v {
                    "true" => true,
                    "false" => false,
                    _ => return Err("enabled : true ou false".into()),
                }
            }
            other => return Err(format!("champ inconnu : {other}")),
        }
    }
    if c.name.is_empty() {
        return Err("name manque".into());
    }
    if c.instructions.is_empty() {
        return Err("les instructions manquent, sous l'en-tête".into());
    }
    if c.model.starts_with("codex:") {
        return Err("un agent autonome tourne avec Claude : lui seul sait limiter ses outils".into());
    }
    if let Some(t) = c.tools.iter().find(|t| {
        !t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            || matches!(t.as_str(), "Agent" | "Task" | "mcp__better-vibes" | "mcp__")
    }) {
        return Err(format!("outil refusé : {t}"));
    }
    Ok(c)
}

/// Une adresse à qui l'on peut donner une clé : chiffrée, ou ce PC.
pub fn safe_url(url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|u| {
        u.username().is_empty()
            && u.password().is_none()
            && (u.scheme() == "https"
                || (u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost"))))
    })
}

pub fn parse_sources(raw: &str) -> Result<Vec<Source>, String> {
    if raw.trim().is_empty() {
        return Ok(vec![]);
    }
    let doc: SourceDoc =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| format!("{SOURCES} : {e}"))?;
    for s in &doc.sources {
        if !plain(&s.name) || !plain(&s.key) {
            return Err(format!("{SOURCES} : « {} » : name et key en minuscules, chiffres et tirets", s.name));
        }
        if !safe_url(&s.url) {
            return Err(format!("{SOURCES} : « {} » : il faut une adresse https", s.name));
        }
        if !(1..=1440).contains(&s.every_minutes) {
            return Err(format!("{SOURCES} : « {} » : everyMinutes de 1 à 1440", s.name));
        }
    }
    Ok(doc.sources)
}

pub fn sources(root: &Path) -> Result<Vec<Source>, String> {
    parse_sources(&std::fs::read_to_string(Layout::of(root).item("sources.json")).unwrap_or_default())
}

/// Le dossier des fiches : celui du dépôt, quand le projet en contient un.
pub fn folder(root: &Path) -> PathBuf {
    Layout::of(root).item("agents")
}

pub fn load(root: &Path, id: &str) -> Result<Card, String> {
    if !plain(id) {
        return Err(format!("nom de fiche invalide : {id}"));
    }
    let raw = std::fs::read_to_string(folder(root).join(format!("{id}.md")))
        .map_err(|_| format!("{DIR}/{id}.md n'existe pas"))?;
    parse(id, &raw).map_err(|e| format!("{DIR}/{id}.md : {e}"))
}

/// Les fiches du projet, dans l'ordre des noms ; `Err` pour celles qui ne se lisent pas.
pub fn all(root: &Path) -> Vec<Result<Card, String>> {
    let mut ids: Vec<String> = std::fs::read_dir(folder(root))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".md").map(str::to_string))
        .collect();
    ids.sort();
    ids.iter().map(|id| load(root, id)).collect()
}

/// Une fiche et tout ce dont elle dépend.
pub struct Whole {
    pub card: Card,
    pub sources: Vec<Source>,
    pub servers: Vec<Server>,
    pub print: String,
}

/// Rassemble, et refuse ce qui ne tiendrait pas : une source ou un serveur
/// nommé mais pas déclaré, une clé promise à une adresse non chiffrée.
pub fn whole(store: &SharedStore, project_id: &str, card: Card) -> Result<Whole, String> {
    let root = crate::projects::root_of(store, project_id)?;
    let known = sources(&root)?;
    let mut mine = vec![];
    for name in &card.sources {
        mine.push(
            known
                .iter()
                .find(|s| s.name == *name)
                .cloned()
                .ok_or(format!("source inconnue : {name} (à déclarer dans {SOURCES})"))?,
        );
    }
    let declared = crate::mcpconf::load(store, project_id)?;
    let mut servers: Vec<Server> = vec![];
    for t in &card.tools {
        let Some(name) = t.strip_prefix("mcp__").and_then(|r| r.split("__").next()) else { continue };
        if name == crate::mcpconf::OURS || servers.iter().any(|s| s.name == name) {
            continue;
        }
        let s = declared
            .iter()
            .find(|s| s.name == name && !s.off)
            .ok_or(format!("serveur MCP inconnu : {name} (à déclarer dans .better-vibes/mcp.json)"))?;
        crate::mcpconf::keys_safe(s)?;
        servers.push(s.clone());
    }
    let print = print_of(&card, &mine, &servers);
    Ok(Whole { card, sources: mine, servers, print })
}

/// La cadence n'y est pas : passer de 1 à 5 minutes ne change aucun droit.
fn print_of(card: &Card, sources: &[Source], servers: &[Server]) -> String {
    let sources: Vec<_> = sources.iter().map(|s| (&s.name, &s.url, &s.key)).collect();
    let all = serde_json::json!([card.id, card.raw, sources, servers]).to_string();
    ring::digest::digest(&ring::digest::SHA256, all.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

// ─── L'accord ────────────────────────────────────────────────────────────────

/// `projet/fiche` → l'empreinte acceptée.
type Approvals = BTreeMap<String, String>;

static LOCK: Mutex<()> = Mutex::new(());

fn approvals_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(&dir);
    Ok(dir.join("agent-approvals.json"))
}

fn approvals(app: &AppHandle) -> Approvals {
    approvals_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn approved(app: &AppHandle, project_id: &str, w: &Whole) -> bool {
    approvals(app).get(&format!("{project_id}/{}", w.card.id)) == Some(&w.print)
}

pub fn approve(app: &AppHandle, project_id: &str, id: &str, print: &str) -> Result<(), String> {
    let _held = held(&LOCK);
    let mut all = approvals(app);
    all.insert(format!("{project_id}/{id}"), print.into());
    let body = serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(approvals_path(app)?, body).map_err(|e| e.to_string())
}

/// Ce que l'humain lit avant de dire oui : tout, les instructions en entier.
pub fn question(w: &Whole, missing_keys: &[String]) -> String {
    let c = &w.card;
    let or = |s: String, none: &str| if s.is_empty() { none.to_string() } else { s };
    let mut out = format!(
        "Valider l'agent « {} » ? Une fois validé et activé, il part seul.\n\n\
         - État : {}\n- Modèle : {}\n- Outils : {}\n- Sources : {}\n",
        c.name,
        if c.enabled { "activé" } else { "désactivé, il ne partira pas" },
        or(c.model.clone(), "celui par défaut"),
        or(c.tools.join(", "), "aucun"),
        or(
            w.sources.iter().map(|s| format!("{} ({}, toutes les {} min)", s.name, s.url, s.every_minutes)).collect::<Vec<_>>().join(", "),
            "aucune"
        ),
    );
    for s in &w.servers {
        let at = if s.url.is_empty() { format!("{} {}", s.command, s.args.join(" ")) } else { s.url.clone() };
        out += &format!("- Serveur MCP {} : {}\n", s.name, at.trim());
    }
    out += &format!("- Limites : {} à la fois, {} par jour\n", c.max_parallel, c.max_per_day);
    if !missing_keys.is_empty() {
        out += &format!("- Clé à saisir au PC, dans les réglages du projet : {}\n", missing_keys.join(", "));
    }
    if c.enabled {
        out += "- Better Vibes restera actif en arrière-plan sur ce PC\n";
    }
    format!("{out}\nSes instructions :\n\n{}", c.instructions)
}

// ─── Les clés ────────────────────────────────────────────────────────────────

/// Le nom d'une clé dans le coffre du projet.
pub fn slot(key: &str) -> String {
    format!("source:{key}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    name: String,
    slot: String,
    present: bool,
}

/// Les clés que ce projet attend, et si elles y sont. Jamais leur valeur.
#[tauri::command(async)]
pub fn source_keys(store: tauri::State<'_, SharedStore>, project_id: String) -> Result<Vec<Key>, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    let mut names: Vec<String> = sources(&root)?.into_iter().map(|s| s.key).collect();
    for s in crate::mcpconf::load(&store, &project_id)? {
        names.extend(crate::mcpconf::keys_of(&s));
    }
    names.sort();
    names.dedup();
    Ok(names
        .into_iter()
        .map(|name| Key { present: present(&project_id, &name), slot: slot(&name), name })
        .collect())
}

pub fn present(project_id: &str, key: &str) -> bool {
    crate::secrets::read(project_id, &slot(key)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CARD: &str = "---\nname: Agent tâches\nmodel: claude-opus-5-6\nsources: [v3-tasks]\ntools: [Read, mcp__v3-tasks]\nmaxParallel: 1\nenabled: true\n---\nRéponds.\n";

    #[test]
    fn une_fiche_se_lit() {
        let c = parse("taches-v3", CARD).unwrap();
        assert_eq!(c.name, "Agent tâches");
        assert_eq!(c.tools, ["Read", "mcp__v3-tasks"]);
        assert_eq!((c.max_parallel, c.max_per_day, c.enabled), (1, 30, true));
        assert_eq!(c.instructions, "Réponds.");
        assert_eq!(parse("taches-v3", &CARD.replace('\n', "\r\n")).unwrap(), c, "les fins de ligne ne changent rien");
    }

    #[test]
    fn ce_qui_est_douteux_est_refuse() {
        assert!(parse("x", &CARD.replace("tools:", "tool:")).is_err());
        assert!(parse("x", &CARD.replace("Read", "Bash(rm *)")).is_err());
        assert!(parse("x", &CARD.replace("Read", "Agent")).is_err(), "pas de sous-agent caché");
        assert!(parse("x", &CARD.replace("claude-opus-5-6", "codex:gpt")).is_err());
        assert!(parse("../x", CARD).is_err());
        assert!(!parse("x", &CARD.replace("enabled: true\n", "")).unwrap().enabled, "désactivé par défaut");
    }

    #[test]
    fn l_empreinte_suit_ce_qui_donne_des_droits() {
        let c = parse("x", CARD).unwrap();
        let s = |url: &str, every: u64| {
            vec![Source { name: "a".into(), url: url.into(), key: "k".into(), every_minutes: every }]
        };
        let base = print_of(&c, &s("https://a", 1), &[]);
        assert_eq!(base, print_of(&c, &s("https://a", 5), &[]), "la cadence se change librement");
        assert_ne!(base, print_of(&c, &s("https://b", 1), &[]), "la clé partirait ailleurs");
        let other = parse("x", &CARD.replace("Réponds.", "Réponds !")).unwrap();
        assert_ne!(base, print_of(&other, &s("https://a", 1), &[]));
        let server = Server { name: "v3-tasks".into(), url: "https://c".into(), ..Default::default() };
        assert_ne!(base, print_of(&c, &s("https://a", 1), &[server]));
    }

    #[test]
    fn une_cle_ne_part_qu_en_chiffre() {
        assert!(safe_url("https://admin.example.com"));
        assert!(safe_url("http://127.0.0.1:4000"));
        assert!(!safe_url("http://example.com"));
        assert!(!safe_url("http://127.0.0.1.example.com"));
        assert!(!safe_url("https://a:b@example.com"));
        assert!(parse_sources(r#"{"sources":[{"name":"a","url":"https://a","key":"k","secret":"x"}]}"#).is_err());
        assert_eq!(parse_sources(r#"{"sources":[{"name":"a","url":"https://a","key":"k"}]}"#).unwrap()[0].every_minutes, 5);
    }
}
