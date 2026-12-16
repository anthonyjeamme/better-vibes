//! Les serveurs MCP que **le moteur** connaît, par fournisseur.
//!
//! Pas ceux du projet (`.better-vibes/mcp.json`, passés à chaque session) :
//! ceux que Claude Code ou Codex ont dans leur propre configuration. On ne la
//! réécrit jamais à leur place — on appelle la commande qu'une personne
//! taperait (`claude mcp …`, `codex mcp …`) et on montre ce qu'elle répond. Le
//! moteur est l'autorité, nous sommes la surface.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::{Launcher, Procs};

/// Au-delà, on rend la main sans réponse : la vérification ouvre chaque
/// serveur, et une adresse muette tiendrait le panneau ouvert pour la journée.
pub const HEALTH_MAX: Duration = Duration::from_secs(25);

/// Une connexion passe par un navigateur et par quelqu'un qui s'y identifie.
pub const LOGIN_MAX: Duration = Duration::from_secs(300);

/// Le moteur dont on parle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Engine {
    Claude,
    Codex,
}

impl Engine {
    /// `claude` par défaut : c'était le seul avant, et un appel qui ne dit
    /// rien vient de là.
    pub fn from_id(id: Option<&str>) -> Self {
        match id {
            Some("codex") => Engine::Codex,
            _ => Engine::Claude,
        }
    }

    fn word(self) -> &'static str {
        match self {
            Engine::Claude => "claude",
            Engine::Codex => "codex",
        }
    }
}

/// Un serveur que le moteur connaît, **tel qu'il le dit lui-même**.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Known {
    pub name: String,
    /// La commande ou l'adresse, telle qu'il l'écrit.
    pub target: String,
    /// `ok` il répond, `ko` il ne répond pas (ou il est éteint), `wait` il
    /// attend quelque chose de nous. Vide : la ligne ne se prononce pas.
    pub state: String,
    /// Les mots du moteur quand il n'a dit ni oui ni non.
    pub note: String,
}

/// Un serveur à ajouter chez le moteur.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct NewServer {
    pub name: String,
    /// `http`, `sse` ou `stdio`.
    pub kind: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub url: String,
    pub headers: Vec<(String, String)>,
}

/// La ligne de commande d'un moteur, et de quoi la tuer en entier.
pub struct Cli {
    pub launcher: Launcher,
    pub procs: Arc<dyn Procs>,
}

impl Cli {
    /// Appelle le moteur et rend `(réussi, tout ce qu'il a écrit)`.
    ///
    /// **Un délai, toujours** : ces commandes ouvrent des connexions. Les deux
    /// sorties sont lues pendant qu'il tourne — sans quoi un tuyau plein le
    /// bloquerait pendant qu'on attend sa fin.
    pub fn run(&self, cwd: &Path, args: &[String], max: Duration) -> Result<(bool, String), String> {
        let said = format!("{} {}", self.launcher.program.display(), args.join(" "));
        let mut cmd = self.launcher.command();
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        self.procs.prepare(&mut cmd);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("« {said} » n'a pas pu démarrer : {e}"))?;
        self.procs.adopt(&child);

        let drain = |r: Option<Box<dyn Read + Send>>| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                if let Some(mut r) = r {
                    let _ = r.read_to_end(&mut buf);
                }
                buf
            })
        };
        let out = drain(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
        let err = drain(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>));

        let until = Instant::now() + max;
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break s,
                Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(120)),
                Ok(None) => {
                    self.procs.kill(child);
                    return Err(format!("« {said} » n'a pas répondu à temps."));
                }
                Err(e) => return Err(format!("« {said} » : {e}")),
            }
        };
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.join().unwrap_or_default()),
            String::from_utf8_lossy(&err.join().unwrap_or_default())
        );
        Ok((status.success(), text))
    }

    /// Lance et rend la sortie si tout va bien, le texte du moteur sinon.
    fn ask(&self, engine: Engine, root: &Path, args: Vec<String>, max: Duration) -> Result<String, String> {
        let (ok, text) = self.run(root, &args, max)?;
        let text = plain(&text).trim().to_string();
        if ok {
            Ok(text)
        } else if text.is_empty() {
            Err(format!("« {} {} » a échoué sans rien dire.", engine.word(), args.join(" ")))
        } else {
            Err(text)
        }
    }
}

/// Les couleurs du terminal, enlevées.
pub fn plain(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        for c in chars.by_ref() {
            if c.is_ascii_alphabetic() {
                break;
            }
        }
    }
    out
}

/// `nom: cible - ✔ Connected`, la sortie de `claude mcp list`.
///
/// Le nom peut porter des espaces (« claude.ai Gmail »), la cible porte des
/// deux-points (`https://`) : on coupe au **premier** `: ` pour le nom, au
/// **dernier** ` - ` pour l'état. Un état qu'on ne connaît pas reste un état.
pub fn parse_claude_list(raw: &str) -> Vec<Known> {
    let mut out = Vec::new();
    for line in plain(raw).lines() {
        let line = line.trim();
        let Some((name, rest)) = line.split_once(": ") else {
            continue;
        };
        if name.is_empty() || rest.is_empty() {
            continue;
        }
        let (target, tail) = match rest.rsplit_once(" - ") {
            Some((t, s)) if s.chars().count() <= 60 => (t, s.trim()),
            _ => (rest, ""),
        };
        let state = match tail {
            "" => "",
            s if s.contains("Connected") => "ok",
            s if s.contains("Failed") || s.contains("failed") => "ko",
            _ => "wait",
        };
        out.push(Known {
            name: name.to_string(),
            target: target.trim().to_string(),
            note: if state == "wait" {
                tail.trim_start_matches(|c: char| !c.is_alphanumeric()).to_string()
            } else {
                String::new()
            },
            state: state.to_string(),
        });
    }
    out
}

fn target_of(transport: &Value) -> String {
    if let Some(url) = transport.get("url").and_then(Value::as_str) {
        return url.to_string();
    }
    let cmd = transport.get("command").and_then(Value::as_str).unwrap_or("");
    let args: Vec<&str> = transport
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    format!("{cmd} {}", args.join(" ")).trim().to_string()
}

/// `codex mcp list --json`.
///
/// Codex n'ouvre pas les serveurs pour les lister : il ne dit donc pas s'ils
/// répondent, seulement s'ils sont allumés et s'il leur manque une connexion.
/// On ne prétend pas plus.
pub fn parse_codex_list(raw: &str) -> Result<Vec<Known>, String> {
    // Codex peut écrire un avertissement avant le JSON : on prend à partir du
    // premier crochet.
    let start = raw.find('[').ok_or_else(|| raw.trim().to_string())?;
    let list: Vec<Value> = serde_json::from_str(raw[start..].trim())
        .map_err(|e| format!("réponse de Codex illisible ({e})"))?;
    Ok(list
        .iter()
        .filter_map(|s| {
            let name = s.get("name")?.as_str()?.to_string();
            let enabled = s.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let auth = s.get("auth_status").and_then(Value::as_str).unwrap_or("");
            let (state, note) = if !enabled {
                let why = s
                    .get("disabled_reason")
                    .and_then(Value::as_str)
                    .unwrap_or("disabled");
                ("ko", why.to_string())
            } else if auth.to_lowercase().contains("not") {
                ("wait", auth.to_string())
            } else {
                ("", String::new())
            };
            Some(Known {
                name,
                target: s.get("transport").map(target_of).unwrap_or_default(),
                state: state.into(),
                note,
            })
        })
        .collect())
}

/// Une valeur TOML simple : `'…'`, `"…"`, ou une liste de chaînes.
fn toml_strings(v: &str) -> Vec<String> {
    let v = v.trim();
    let inner = v.strip_prefix('[').and_then(|r| r.strip_suffix(']')).unwrap_or(v);
    let mut out = Vec::new();
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' || c == '\'' {
            let mut s = String::new();
            while let Some(d) = chars.next() {
                if d == c {
                    break;
                }
                if d == '\\' && c == '"' {
                    if let Some(e) = chars.next() {
                        s.push(e);
                    }
                    continue;
                }
                s.push(d);
            }
            out.push(s);
        }
    }
    out
}

/// Les `[mcp_servers.<nom>]` de `~/.codex/config.toml`, sans rien lancer.
///
/// Un lecteur minimal : les clés `command`, `args` et `url` des tables de
/// premier niveau. Les sous-tables (`[mcp_servers.x.env]`) ne sont pas des
/// serveurs.
pub fn parse_codex_toml(raw: &str) -> Vec<Known> {
    let mut out: Vec<(String, String, Vec<String>, String)> = Vec::new();
    let mut current: Option<usize> = None;
    for line in raw.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            current = None;
            let header = line.trim_start_matches('[').trim_end_matches(']').trim();
            if let Some(rest) = header.strip_prefix("mcp_servers.") {
                let name = rest.trim_matches(|c| c == '"' || c == '\'');
                // Une sous-table : le nom porte encore un point hors guillemets.
                let quoted = rest.starts_with('"') || rest.starts_with('\'');
                if quoted || !name.contains('.') {
                    out.push((name.to_string(), String::new(), Vec::new(), String::new()));
                    current = Some(out.len() - 1);
                }
            }
            continue;
        }
        let Some(i) = current else { continue };
        let Some((key, value)) = line.split_once('=') else { continue };
        match key.trim() {
            "command" => out[i].1 = toml_strings(value).into_iter().next().unwrap_or_default(),
            "args" => out[i].2 = toml_strings(value),
            "url" => out[i].3 = toml_strings(value).into_iter().next().unwrap_or_default(),
            _ => {}
        }
    }
    out.into_iter()
        .map(|(name, command, args, url)| Known {
            name,
            target: if url.is_empty() {
                format!("{command} {}", args.join(" ")).trim().to_string()
            } else {
                url
            },
            state: String::new(),
            note: String::new(),
        })
        .collect()
}

fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()
}

/// Les serveurs écrits dans les fichiers du moteur, **tout de suite** et sans
/// état : la liste s'affiche pendant que le moteur vérifie, et sa réponse la
/// remplace quand elle arrive.
pub fn files(engine: Engine, root: &Path, home: &Path) -> Vec<Known> {
    let mut out: Vec<Known> = Vec::new();
    match engine {
        Engine::Claude => {
            let mut take = |value: &Value| {
                let Some(map) = value.as_object() else { return };
                for (name, entry) in map {
                    if out.iter().any(|k| k.name == *name) {
                        continue;
                    }
                    out.push(Known {
                        name: name.clone(),
                        target: target_of(entry),
                        state: String::new(),
                        note: String::new(),
                    });
                }
            };
            // Le projet d'abord — c'est le plus précis —, puis la machine.
            if let Some(v) = read_json(&root.join(".mcp.json")) {
                take(&v["mcpServers"]);
            }
            if let Some(v) = read_json(&home.join(".claude.json")) {
                if let Some(projects) = v.get("projects").and_then(Value::as_object) {
                    let mine = root.to_string_lossy().replace('\\', "/").to_lowercase();
                    for (path, node) in projects {
                        if path.replace('\\', "/").to_lowercase() == mine {
                            take(&node["mcpServers"]);
                        }
                    }
                }
                take(&v["mcpServers"]);
            }
        }
        Engine::Codex => {
            let config = std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"))
                .join("config.toml");
            if let Ok(raw) = std::fs::read_to_string(config) {
                out = parse_codex_toml(&raw);
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

/// Ce que le moteur tient, d'après lui.
pub fn list(engine: Engine, cli: &Cli, root: &Path) -> Result<Vec<Known>, String> {
    match engine {
        Engine::Claude => {
            let (ok, text) = cli.run(root, &["mcp".into(), "list".into()], HEALTH_MAX)?;
            let list = parse_claude_list(&text);
            // Sortie illisible : on le dit plutôt que de rendre une liste vide,
            // qui se lirait comme « le moteur n'a rien ».
            if list.is_empty() && !ok {
                return Err(plain(&text).trim().to_string());
            }
            Ok(list)
        }
        Engine::Codex => {
            let (ok, text) =
                cli.run(root, &["mcp".into(), "list".into(), "--json".into()], HEALTH_MAX)?;
            if !ok {
                return Err(plain(&text).trim().to_string());
            }
            parse_codex_list(&text)
        }
    }
}

/// Un geste sur un serveur que le moteur tient : `login`, `logout`, `remove`.
pub fn act(engine: Engine, cli: &Cli, root: &Path, action: &str, name: &str) -> Result<String, String> {
    let max = match action {
        "login" => LOGIN_MAX,
        "logout" | "remove" => HEALTH_MAX,
        _ => return Err(format!("geste inconnu : {action}")),
    };
    cli.ask(engine, root, vec!["mcp".into(), action.into(), name.into()], max)
}

/// La ligne de commande d'un ajout. Séparée pour se vérifier sans moteur.
///
/// Claude range selon la portée (`local` : ce projet, `user` : partout).
/// Codex n'a qu'une portée, la machine, et ne sait pas poser d'en-têtes sur
/// un serveur HTTP : on le dit plutôt que de les perdre en silence.
pub fn add_args(engine: Engine, s: &NewServer, scope: &str) -> Result<Vec<String>, String> {
    let name = s.name.trim().to_string();
    if name.is_empty() {
        return Err("Un serveur a besoin d'un nom.".into());
    }
    let http = s.kind == "http" || s.kind == "sse";
    if http && s.url.trim().is_empty() {
        return Err("Une adresse manque.".into());
    }
    if !http && s.command.trim().is_empty() {
        return Err("Une commande manque.".into());
    }
    let args_of = || s.args.iter().map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
    let mut args: Vec<String> = vec!["mcp".into(), "add".into()];
    match engine {
        Engine::Claude => {
            let scope = if scope == "user" { "user" } else { "local" };
            args.extend([name, "-s".into(), scope.into()]);
            if http {
                args.extend(["-t".into(), s.kind.clone(), s.url.trim().to_string()]);
                for (k, v) in &s.headers {
                    args.extend(["-H".into(), format!("{k}: {v}")]);
                }
            } else {
                for (k, v) in &s.env {
                    args.extend(["-e".into(), format!("{k}={v}")]);
                }
                // `--` avant la commande : ses options ne sont pas les nôtres.
                args.push("--".into());
                args.push(s.command.trim().to_string());
                args.extend(args_of());
            }
        }
        Engine::Codex => {
            if http {
                if !s.headers.is_empty() {
                    return Err("Codex ne sait pas poser d'en-têtes sur un serveur HTTP : ajoute-le sans, ou dans la configuration de Codex.".into());
                }
                args.extend([name, "--url".into(), s.url.trim().to_string()]);
            } else {
                args.push(name);
                for (k, v) in &s.env {
                    args.extend(["--env".into(), format!("{k}={v}")]);
                }
                args.push("--".into());
                args.push(s.command.trim().to_string());
                args.extend(args_of());
            }
        }
    }
    Ok(args)
}

pub fn add(engine: Engine, cli: &Cli, root: &Path, s: &NewServer, scope: &str) -> Result<String, String> {
    let args = add_args(engine, s, scope)?;
    cli.ask(engine, root, args, HEALTH_MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// La sortie réelle de `claude mcp list`, telle qu'elle est tombée ici.
    #[test]
    fn la_liste_de_claude_se_lit() {
        let raw = "Checking MCP server health…\n\n\
            claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - \u{2714} Connected\n\
            mongodb-atlas: cmd /c npx -y mongodb-mcp-server - \u{2714} Connected\n\
            cassé: node serveur.js - \u{2718} Failed to connect\n\
            notion: https://mcp.notion.com/mcp - \u{23f8} Pending authentication\n";
        let list = parse_claude_list(raw);
        assert_eq!(list.len(), 4, "{list:?}");
        assert_eq!(list[0].name, "claude.ai Gmail");
        assert_eq!(list[0].target, "https://gmailmcp.googleapis.com/mcp/v1");
        assert_eq!(list[0].state, "ok");
        assert_eq!(list[1].target, "cmd /c npx -y mongodb-mcp-server");
        assert_eq!(list[2].state, "ko");
        assert_eq!(list[3].state, "wait");
        assert_eq!(list[3].note, "Pending authentication");
    }

    #[test]
    fn les_couleurs_du_terminal_ne_se_lisent_pas() {
        let raw = "\u{1b}[1mx\u{1b}[0m: node a.js - \u{1b}[32m\u{2714} Connected\u{1b}[0m";
        let list = parse_claude_list(raw);
        assert_eq!(list[0].name, "x");
        assert_eq!(list[0].state, "ok");
    }

    /// La forme réelle de `codex mcp list --json` sur ce poste.
    #[test]
    fn la_liste_de_codex_se_lit() {
        let raw = r#"note: something
        [
          { "name": "codex_app", "enabled": false, "disabled_reason": null,
            "transport": { "type": "stdio", "command": "cmd.exe", "args": ["/d", "/c", "x.cmd"] },
            "auth_status": "unsupported" },
          { "name": "docs", "enabled": true, "disabled_reason": null,
            "transport": { "type": "streamable_http", "url": "https://docs.test/mcp" },
            "auth_status": "not_logged_in" },
          { "name": "ok", "enabled": true, "transport": { "type": "stdio", "command": "node", "args": [] },
            "auth_status": "unsupported" }
        ]"#;
        let list = parse_codex_list(raw).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].state, "ko");
        assert_eq!(list[0].note, "disabled");
        assert_eq!(list[0].target, "cmd.exe /d /c x.cmd");
        assert_eq!(list[1].state, "wait");
        assert_eq!(list[1].target, "https://docs.test/mcp");
        assert_eq!(list[2].state, "");
        assert!(parse_codex_list("erreur sans json").is_err());
    }

    #[test]
    fn la_configuration_de_codex_se_lit_sans_lancer_codex() {
        let raw = r#"
notify = [ "x.exe", "turn-ended" ]

[mcp_servers.node_repl]
args = []
command = 'C:\Program Files\node_repl.exe'
startup_timeout_sec = 120

[mcp_servers.node_repl.env]
NODE_PATH = 'x'

[mcp_servers.docs]
url = "https://docs.test/mcp"

[mcp_servers."a.b"]
command = "npx"
args = ["-y", "pkg"]

[plugins."x@y"]
enabled = true
"#;
        let list = parse_codex_toml(raw);
        let names: Vec<&str> = list.iter().map(|k| k.name.as_str()).collect();
        assert_eq!(names, vec!["node_repl", "docs", "a.b"]);
        assert_eq!(list[0].target, r"C:\Program Files\node_repl.exe");
        assert_eq!(list[1].target, "https://docs.test/mcp");
        assert_eq!(list[2].target, "npx -y pkg");
    }

    #[test]
    fn un_ajout_parle_la_langue_de_chaque_moteur() {
        let stdio = NewServer {
            name: "c7".into(),
            kind: "stdio".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "c7".into()],
            env: vec![("K".into(), "V".into())],
            ..Default::default()
        };
        assert_eq!(
            add_args(Engine::Claude, &stdio, "user").unwrap(),
            vec!["mcp", "add", "c7", "-s", "user", "-e", "K=V", "--", "npx", "-y", "c7"]
        );
        assert_eq!(
            add_args(Engine::Codex, &stdio, "user").unwrap(),
            vec!["mcp", "add", "c7", "--env", "K=V", "--", "npx", "-y", "c7"]
        );
        let http = NewServer {
            name: "d".into(),
            kind: "http".into(),
            url: "https://d.test".into(),
            ..Default::default()
        };
        assert_eq!(
            add_args(Engine::Codex, &http, "local").unwrap(),
            vec!["mcp", "add", "d", "--url", "https://d.test"]
        );
        assert_eq!(
            add_args(Engine::Claude, &http, "local").unwrap(),
            vec!["mcp", "add", "d", "-s", "local", "-t", "http", "https://d.test"]
        );
        let headed = NewServer { headers: vec![("A".into(), "b".into())], ..http };
        assert!(add_args(Engine::Codex, &headed, "local").is_err());
        assert!(add_args(Engine::Claude, &NewServer::default(), "local").is_err());
    }
}
