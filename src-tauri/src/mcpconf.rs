//! Les serveurs MCP que ce projet ajoute à son agent.
//!
//! `.better-vibes/mcp.json`, dans le dépôt (§6) : lisible, versionné, éditable
//! à la main. Le fichier porte la forme que toutes les documentations MCP
//! publient — `{ "mcpServers": { … } }` — pour qu'un extrait trouvé ailleurs se
//! colle ici sans traduction.
//!
//! **Ce n'est pas le `.mcp.json` de Claude Code**, et c'est un choix. Ce que le
//! moteur charge tout seul dépend d'une approbation gardée hors du dépôt, dans
//! son fichier à lui : un serveur écrit ici serait déclaré sans être forcément
//! branché, et rien à l'écran ne saurait dire lequel des deux états est vrai.
//! On passe donc la liste nous-mêmes à l'ouverture de chaque session — voir
//! `acp.rs` — et ce qui est écrit là est exactement ce que l'agent reçoit.
//!
//! **Un secret n'a pas sa place dans un fichier versionné.** Une valeur écrite
//! `${JETON}` est lue dans l'environnement de l'application au lancement : la
//! clé reste dehors, le dépôt ne porte que son nom.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::held::held;
use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "mcp.json";

/// Le nom de l'atelier, qui ne se prête pas.
///
/// Le moteur range les serveurs par nom : un homonyme prendrait la place du
/// nôtre, c'est-à-dire des services, des commandes et des tâches. Refusé à
/// l'écriture ici, écarté à l'ouverture de la session dans `acp.rs`.
pub const OURS: &str = "better-vibes";

/// Un serveur, à plat — la forme que l'écran manipule.
///
/// Les deux natures vivent dans la même structure, les champs de l'autre
/// laissés vides. Deux structures auraient obligé à choisir avant de savoir :
/// on tape une adresse, on se ravise, on tape une commande, et rien de ce qu'on
/// avait écrit ne doit disparaître en chemin.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Server {
    /// Ce qui préfixe les outils chez le moteur : `mcp__<nom>__<outil>`. D'où
    /// les caractères permis, plus bas.
    pub name: String,
    /// `stdio` — un processus qu'on lance — ou `http` / `sse` — une adresse.
    pub kind: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    /// Éteint : il reste écrit, il n'est simplement pas donné à l'agent.
    pub off: bool,
}

/// Une entrée du fichier. `type` absent = un processus à lancer : c'est la
/// convention MCP, et on ne s'en écarte pas.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Entry {
    #[serde(default, rename = "type", skip_serializing_if = "String::is_empty")]
    kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    url: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    headers: BTreeMap<String, String>,
    /// Le seul champ qui ne vienne d'aucune documentation. Un serveur éteint
    /// reste écrit : on le rallume sans le retaper.
    #[serde(default, skip_serializing_if = "not")]
    disabled: bool,
}

fn not(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Doc {
    #[serde(default)]
    mcp_servers: BTreeMap<String, Entry>,
}

fn path(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    Ok(root_of(store, project_id)?.join(DIR).join(FILE))
}

/// Un nom qui puisse préfixer des outils : lettres, chiffres, tiret, souligné.
///
/// Refusé plutôt que corrigé. Un nom réécrit dans notre dos, c'est la
/// documentation qu'on avait sous les yeux qui ne décrit plus ce qui est
/// branché, et un `mcp__…` introuvable dans les journaux.
fn named(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// `${JETON}` et `${JETON:-valeur par défaut}`, lus dans l'environnement.
///
/// Ce qu'on ne sait pas remplacer reste tel quel : une valeur qui porte
/// vraiment ces caractères n'est pas mutilée, et un nom mal tapé se voit dans
/// la configuration du serveur au lieu de disparaître en silence.
fn expand(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(at) = rest.find("${") {
        out.push_str(&rest[..at]);
        let after = &rest[at + 2..];
        let Some(end) = after.find('}') else {
            // Une accolade jamais fermée : le reste part tel quel, ouverture
            // comprise. Ce qui précède est déjà posé, il ne repasse pas.
            out.push_str(&rest[at..]);
            return out;
        };
        let body = &after[..end];
        let (name, fallback) = match body.split_once(":-") {
            Some((n, d)) => (n, d),
            None => (body, ""),
        };
        match std::env::var(name.trim()) {
            Ok(v) => out.push_str(&v),
            Err(_) => out.push_str(fallback),
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

fn from_entry(name: &str, e: Entry) -> Server {
    // La nature se déduit quand elle n'est pas écrite : une adresse ne se lance
    // pas, une commande ne se joint pas. Les extraits collés d'une
    // documentation omettent `type` une fois sur deux.
    let kind = match e.kind.trim() {
        "http" | "sse" => e.kind.trim().to_string(),
        "stdio" => "stdio".into(),
        _ if !e.url.trim().is_empty() => "http".into(),
        _ => "stdio".into(),
    };
    Server {
        name: name.to_string(),
        kind,
        command: e.command,
        args: e.args,
        env: e.env,
        url: e.url,
        headers: e.headers,
        off: e.disabled,
    }
}

fn to_entry(s: &Server) -> Entry {
    let http = s.kind == "http" || s.kind == "sse";
    Entry {
        // `stdio` ne s'écrit pas : son absence est ce que la convention MCP
        // appelle un processus, et le fichier reste collable ailleurs.
        kind: if http { s.kind.clone() } else { String::new() },
        command: if http { String::new() } else { s.command.trim().to_string() },
        args: if http { Vec::new() } else { s.args.clone() },
        env: if http { BTreeMap::new() } else { s.env.clone() },
        url: if http { s.url.trim().to_string() } else { String::new() },
        headers: if http { s.headers.clone() } else { BTreeMap::new() },
        disabled: s.off,
    }
}

/// Le fichier, tel qu'il est écrit. `Err` quand on ne sait pas le lire : voir
/// `mcp_servers_write` — l'écran doit pouvoir le dire plutôt que montrer une
/// liste vide qui ment.
fn parse(raw: &str) -> Result<Vec<Server>, String> {
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let doc: Doc = serde_json::from_str(raw)
        .map_err(|e| format!("{DIR}/{FILE} est illisible ({e}) : on n'y touche pas"))?;
    Ok(doc
        .mcp_servers
        .into_iter()
        .map(|(name, e)| from_entry(&name, e))
        .collect())
}

fn render(servers: &[Server]) -> Result<String, String> {
    let doc = Doc {
        mcp_servers: servers
            .iter()
            .map(|s| (s.name.clone(), to_entry(s)))
            .collect(),
    };
    let mut out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    out.push('\n');
    Ok(out)
}

pub fn load(store: &SharedStore, project_id: &str) -> Result<Vec<Server>, String> {
    let p = path(store, project_id)?;
    parse(&std::fs::read_to_string(&p).unwrap_or_default())
}

/// Ce qu'on passe à l'agent à l'ouverture d'une session, à la forme que
/// l'adaptateur ACP attend.
///
/// Un serveur éteint, sans commande ou sans adresse ne part pas : une entrée à
/// moitié écrite ferait échouer l'ouverture de la session entière, et c'est la
/// conversation tout entière qui n'existerait plus.
pub fn acp_servers(store: &SharedStore, project_id: &str) -> Vec<Value> {
    match load(store, project_id) {
        Ok(list) => list.iter().filter(|s| !s.off).filter_map(shape).collect(),
        Err(e) => {
            log::warn!("[mcp] {e} — l'agent n'aura que l'atelier");
            Vec::new()
        }
    }
}

fn shape(s: &Server) -> Option<Value> {
    let pairs = |m: &BTreeMap<String, String>| {
        m.iter()
            .map(|(k, v)| json!({ "name": k, "value": expand(v) }))
            .collect::<Vec<_>>()
    };
    if s.kind == "http" || s.kind == "sse" {
        let url = expand(s.url.trim());
        if url.is_empty() {
            return None;
        }
        return Some(json!({
            "name": s.name,
            "type": s.kind,
            "url": url,
            "headers": pairs(&s.headers),
        }));
    }
    let command = expand(s.command.trim());
    if command.is_empty() {
        return None;
    }
    // **Pas de champ `type` ici.** L'adaptateur ne reconnaît un processus à
    // lancer qu'à l'absence de cette clé (`!("type" in server)`) ; écrire
    // `"stdio"` fait sauter le serveur sans un mot.
    Some(json!({
        "name": s.name,
        "command": command,
        "args": s.args.iter().map(|a| expand(a)).collect::<Vec<_>>(),
        "env": pairs(&s.env),
    }))
}

// --------------------------------------------------------- ce que le moteur a

/// Un serveur que Claude Code connaît, **tel qu'il le dit lui-même**.
///
/// Pas notre lecture de ses fichiers : sa réponse. La moitié de ce qu'il a
/// branché ne vient d'aucun fichier de cette machine — les connecteurs d'un
/// compte claude.ai arrivent par le compte — et une liste reconstituée depuis
/// `~/.claude.json` en aurait montré un sur cinq en prétendant les montrer
/// tous.
#[derive(Debug, Clone, Serialize)]
pub struct Known {
    pub name: String,
    /// La commande ou l'adresse, telle qu'il l'écrit.
    pub target: String,
    /// `ok` il répond, `ko` il ne répond pas, `wait` il attend quelque chose
    /// de nous — une autorisation, une approbation. Vide : la ligne ne se
    /// prononce pas.
    pub state: String,
    /// Les mots du moteur quand il n'a dit ni oui ni non : « Pending
    /// authentication », « Pending approval ». On les montre tels quels
    /// plutôt que de traduire un état qu'on n'a pas constaté.
    pub note: String,
}

/// Les couleurs du terminal, enlevées. La sortie n'en porte pas quand elle est
/// redirigée, mais ça dépend de la version et personne ne veut relire ça.
fn plain(raw: &str) -> String {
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

/// `nom: cible - ✔ Connected`
///
/// Le nom peut porter des espaces (« claude.ai Gmail »), la cible porte des
/// deux-points (`https://`) : on coupe au **premier** `: ` pour le nom, au
/// **dernier** ` - ` pour l'état. Une ligne qui ne dit pas d'état garde une
/// cible et rien d'autre — on n'invente pas qu'elle répond.
fn parse_list(raw: &str) -> Vec<Known> {
    let mut out = Vec::new();
    for line in plain(raw).lines() {
        let line = line.trim();
        let Some((name, rest)) = line.split_once(": ") else {
            continue;
        };
        if name.is_empty() || rest.is_empty() {
            continue;
        }
        // **Un état qu'on ne connaît pas reste un état.** La version d'avant
        // ne reconnaissait que « Connected » et « Failed » : un serveur en
        // « ⏸ Pending authentication » gardait sa mention collée à son
        // adresse, où elle se faisait couper par la largeur de la ligne. Or
        // c'est justement celui-là qui demande un geste.
        let (target, tail) = match rest.rsplit_once(" - ") {
            // Une fin courte est un verdict ; un tiret dans une adresse ou une
            // ligne de commande précède autre chose.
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
            // Le glyphe est enlevé, les mots restent : « ⏸ » ne se lit pas
            // dans une phrase, « Pending authentication » si.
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

/// Au-delà, on rend la main sans réponse.
///
/// La vérification ouvre chaque serveur pour lui parler : une adresse qui ne
/// répond pas tient le panneau ouvert sur un « on vérifie » qui ne finit
/// jamais. Le moteur a ses propres délais, celui-ci est le nôtre.
const HEALTH_MAX: std::time::Duration = std::time::Duration::from_secs(25);

/// Une connexion passe par un navigateur et par quelqu'un qui s'y identifie :
/// ce n'est pas une commande qui répond, c'est une personne qui revient.
const LOGIN_MAX: std::time::Duration = std::time::Duration::from_secs(300);

/// Appelle Claude Code et rend ce qu'il a écrit, sortie d'erreur comprise.
///
/// **Un délai, toujours.** Ces commandes ouvrent des connexions : sans borne,
/// un serveur muet laisse un processus et un panneau en attente pour la
/// journée. Au bout du compte on tue et on le dit.
fn claude(root: &std::path::Path, args: &[&str], max: std::time::Duration) -> Result<(bool, String), String> {
    let exe = crate::acp::claude_exe()
        .ok_or("Claude Code est introuvable sur cette machine.".to_string())?;
    let said = format!("claude {}", args.join(" "));

    let mut cmd = std::process::Command::new(&exe);
    cmd.args(args)
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    crate::jobs::isolate(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("« {said} » n'a pas pu démarrer : {e}"))?;
    crate::jobs::adopt(&child);

    let until = std::time::Instant::now() + max;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < until => {
                std::thread::sleep(std::time::Duration::from_millis(120));
            }
            Ok(None) => {
                let _ = child.kill();
                return Err(format!("« {said} » n'a pas répondu à temps."));
            }
            Err(e) => return Err(format!("« {said} » : {e}")),
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("« {said} » : {e}"))?;
    Ok((
        out.status.success(),
        plain(&format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )),
    ))
}

fn root_of(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    held(store)
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("projet inconnu : {project_id}"))
}

/// Les serveurs écrits dans les fichiers, **tout de suite**.
///
/// `claude mcp list` met des secondes parce qu'il fait deux choses de plus :
/// il demande au compte ses connecteurs, et il ouvre chaque serveur pour
/// savoir s'il répond. Les définitions, elles, sont sur le disque et se lisent
/// en un clin d'œil — trois fichiers, aucun processus.
///
/// On les rend donc d'abord, sans état : la liste s'affiche pendant que le
/// moteur travaille, et sa réponse la remplace quand elle arrive. Un nom sans
/// état vaut mieux qu'un écran vide, et mentir sur l'état serait pire que les
/// deux.
///
/// **Incomplet par construction** : les connecteurs d'un compte claude.ai ne
/// sont dans aucun fichier d'ici. C'est l'autre moitié, et elle n'arrive
/// qu'avec la réponse du moteur.
#[tauri::command]
pub fn mcp_engine_files(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Known>, String> {
    let root = root_of(&store, &project_id)?;
    let mut out: Vec<Known> = Vec::new();

    let mut take = |value: &Value| {
        let Some(map) = value.as_object() else { return };
        for (name, entry) in map {
            if out.iter().any(|k| k.name == *name) {
                continue;
            }
            let target = entry
                .get("url")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| {
                    let cmd = entry.get("command").and_then(Value::as_str).unwrap_or("");
                    let args: Vec<&str> = entry
                        .get("args")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(Value::as_str).collect())
                        .unwrap_or_default();
                    format!("{cmd} {}", args.join(" ")).trim().to_string()
                });
            out.push(Known {
                name: name.clone(),
                target,
                // Rien : on n'a ouvert aucune connexion, on ne prétend pas
                // savoir qui répond.
                state: String::new(),
                note: String::new(),
            });
        }
    };

    // Le projet d'abord — c'est le plus précis —, puis la machine.
    if let Some(v) = read_json(&root.join(".mcp.json")) {
        take(&v["mcpServers"]);
    }
    if let Some(v) = read_json(&home_config()) {
        // La portée `local` : les serveurs de ce dossier, rangés par chemin.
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

    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

fn read_json(p: &std::path::Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()
}

fn home_config() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".claude.json")
}

/// Ce que `/mcp` compte, et que `claude mcp list` détaille.
///
/// **On demande, on ne déduit pas.** C'est le moteur qui tient cette liste : il
/// y met ses fichiers à lui, ceux du projet, et les connecteurs du compte.
///
/// Ça coûte : la commande ouvre chaque serveur pour savoir s'il répond, donc
/// quelques secondes et quelques processus. C'est pour ça qu'elle part à
/// l'ouverture du panneau et nulle part ailleurs — jamais au démarrage, jamais
/// en fond.
///
/// **L'atelier n'y figure pas, et c'est normal** : on le passe nous-mêmes à
/// l'ouverture de la session, il n'est écrit dans aucune configuration du
/// moteur. Même chose pour les serveurs de ce projet. L'écran le dit.
#[tauri::command]
pub async fn mcp_engine_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Known>, String> {
    let root = root_of(&store, &project_id)?;

    tauri::async_runtime::spawn_blocking(move || {
        let (ok, text) = claude(&root, &["mcp", "list"], HEALTH_MAX)?;
        let list = parse_list(&text);
        // Sortie illisible : on le dit plutôt que de rendre une liste vide,
        // qui se lirait comme « le moteur n'a rien ».
        if list.is_empty() && !ok {
            return Err(text.trim().to_string());
        }
        Ok(list)
    })
    .await
    .map_err(|e| format!("lecture interrompue : {e}"))?
}

/// Les trois gestes que le moteur offre sur un serveur qu'il tient.
///
/// **Aucun n'est de nous.** On ne réécrit pas sa configuration à sa place : on
/// appelle la commande qu'une personne taperait dans un terminal, et on montre
/// ce qu'elle a répondu. C'est la même règle que pour la liste — le moteur est
/// l'autorité, nous sommes la surface.
///
/// Il n'y a pas de « relancer » : la connexion se refait en redemandant la
/// liste, qui vérifie chaque serveur. Un bouton de plus aurait nommé deux
/// choses pour un seul geste.
#[tauri::command]
pub async fn mcp_engine_do(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    action: String,
    name: String,
) -> Result<String, String> {
    let root = root_of(&store, &project_id)?;
    // La liste est fermée ici, pas côté écran : ce qui part dans un processus
    // ne se décide pas dans une fenêtre.
    let max = match action.as_str() {
        "login" => LOGIN_MAX,
        "logout" | "remove" => HEALTH_MAX,
        _ => return Err(format!("geste inconnu : {action}")),
    };

    tauri::async_runtime::spawn_blocking(move || {
        let (ok, text) = claude(&root, &["mcp", &action, &name], max)?;
        let text = text.trim().to_string();
        if ok {
            Ok(text)
        } else {
            Err(if text.is_empty() {
                format!("« claude mcp {action} » a échoué sans rien dire.")
            } else {
                text
            })
        }
    })
    .await
    .map_err(|e| format!("geste interrompu : {e}"))?
}

/// Ajoute un serveur **chez le moteur**, par la commande qu'on taperait.
///
/// On n'écrit pas dans ses fichiers : `claude mcp add` sait où ranger selon la
/// portée, approuver ce qui doit l'être, et refuser un nom déjà pris. Un JSON
/// posé par nous à côté aurait été une seconde vérité, qui dérive au premier
/// changement de format.
///
/// Portée `local` — ce projet, cette machine — ou `user`, partout. Pas de
/// `project` : celui-là écrit un `.mcp.json` que le moteur n'utilise qu'une
/// fois approuvé, et l'approbation se demande dans un terminal.
#[tauri::command]
pub async fn mcp_engine_add(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    server: Server,
    scope: String,
) -> Result<String, String> {
    let root = root_of(&store, &project_id)?;
    let name = server.name.trim().to_string();
    if name.is_empty() {
        return Err("Un serveur a besoin d'un nom.".into());
    }
    let scope = if scope == "user" { "user" } else { "local" };
    let http = server.kind == "http" || server.kind == "sse";

    let mut args: Vec<String> = vec!["mcp".into(), "add".into(), name, "-s".into(), scope.into()];
    if http {
        if server.url.trim().is_empty() {
            return Err("Une adresse manque.".into());
        }
        args.push("-t".into());
        args.push(server.kind.clone());
        args.push(server.url.trim().to_string());
        for (k, v) in &server.headers {
            args.push("-H".into());
            args.push(format!("{k}: {v}"));
        }
    } else {
        if server.command.trim().is_empty() {
            return Err("Une commande manque.".into());
        }
        for (k, v) in &server.env {
            args.push("-e".into());
            args.push(format!("{k}={v}"));
        }
        // `--` avant la commande : sans lui, ses propres options seraient lues
        // comme celles de `claude mcp add`.
        args.push("--".into());
        args.push(server.command.trim().to_string());
        args.extend(server.args.iter().map(|a| a.trim().to_string()).filter(|a| !a.is_empty()));
    }

    tauri::async_runtime::spawn_blocking(move || {
        let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
        let (ok, text) = claude(&root, &borrowed, HEALTH_MAX)?;
        let text = text.trim().to_string();
        if ok {
            Ok(text)
        } else {
            Err(if text.is_empty() {
                "« claude mcp add » a échoué sans rien dire.".to_string()
            } else {
                text
            })
        }
    })
    .await
    .map_err(|e| format!("ajout interrompu : {e}"))?
}

// ------------------------------------------------------------------- commands

#[tauri::command]
pub fn mcp_servers_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Server>, String> {
    load(&store, &project_id)
}

/// Écrit la liste entière, et prévient les agents vivants.
///
/// **Un fichier illisible n'est pas un fichier vide.** Le lire rend une erreur,
/// l'écran la montre à la place de la liste, et l'écriture refuse : sans ça, la
/// configuration de quelqu'un disparaîtrait au premier clic sur un écran qui
/// prétendait n'avoir rien à perdre.
///
/// La liste d'outils est donnée à l'agent une fois, à l'ouverture de sa
/// session : écrire le fichier ne la lui reprend pas. On annonce donc le
/// changement, et l'interface reconstruit ses agents au moment où ils ne font
/// rien — le même chemin que le cran des tâches, pour la même raison.
#[tauri::command]
pub fn mcp_servers_write(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    servers: Vec<Server>,
) -> Result<Vec<Server>, String> {
    let p = path(&store, &project_id)?;
    // Relecture avant écriture : on ne remplace pas ce qu'on n'a pas su lire.
    parse(&std::fs::read_to_string(&p).unwrap_or_default())?;

    let mut clean: Vec<Server> = Vec::new();
    for s in servers {
        let name = s.name.trim().to_string();
        if !named(&name) {
            return Err(format!(
                "nom refusé : « {name} ». Lettres, chiffres, tiret et souligné — c'est ce nom qui préfixe les outils chez le moteur."
            ));
        }
        if name == OURS {
            return Err(format!(
                "« {OURS} » est le nom de l'atelier : les services, les commandes et les tâches passent par lui. Choisis-en un autre."
            ));
        }
        if clean.iter().any(|x| x.name == name) {
            return Err(format!("deux serveurs portent le même nom : « {name} »"));
        }
        let http = s.kind == "http" || s.kind == "sse";
        if http && s.url.trim().is_empty() {
            return Err(format!("« {name} » n'a pas d'adresse"));
        }
        if !http && s.command.trim().is_empty() {
            return Err(format!("« {name} » n'a pas de commande"));
        }
        clean.push(Server {
            name,
            kind: if http { s.kind.clone() } else { "stdio".into() },
            command: s.command.trim().to_string(),
            args: s
                .args
                .iter()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty())
                .collect(),
            url: s.url.trim().to_string(),
            ..s
        });
    }

    let body = render(&clean)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("création impossible : {e}"))?;
    }
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("écriture impossible : {e}"))?;

    // Après l'écriture seulement : une liste qu'on n'a pas su poser n'a rien
    // changé, et il n'y a rien à rejouer.
    use tauri::Emitter;
    let _ = app.emit("settings://tools", &project_id);
    Ok(clean)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn un_extrait_de_documentation_se_lit_tel_quel() {
        let raw = r#"{
          "mcpServers": {
            "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] },
            "acme": { "type": "http", "url": "https://acme.test/mcp" }
          }
        }"#;
        let list = parse(raw).expect("lecture");
        assert_eq!(list.len(), 2);
        let acme = list.iter().find(|s| s.name == "acme").unwrap();
        assert_eq!(acme.kind, "http");
        let c7 = list.iter().find(|s| s.name == "context7").unwrap();
        // `type` absent : c'est un processus, la convention MCP le dit ainsi.
        assert_eq!(c7.kind, "stdio");
        assert_eq!(c7.args, vec!["-y", "@upstash/context7-mcp"]);
    }

    /// Une adresse sans `type` reste une adresse : personne ne lance une URL.
    #[test]
    fn une_adresse_sans_type_reste_une_adresse() {
        let list = parse(r#"{ "mcpServers": { "a": { "url": "https://x.test" } } }"#).unwrap();
        assert_eq!(list[0].kind, "http");
    }

    #[test]
    fn un_fichier_casse_est_refuse_pas_ecrase() {
        assert!(parse("{ pas du json").is_err());
        assert!(parse("[1, 2]").is_err());
        // Vide ou absent, en revanche, c'est une liste vide — pas une erreur.
        assert!(parse("").unwrap().is_empty());
    }

    #[test]
    fn ce_qui_est_ecrit_se_relit() {
        let before = vec![
            Server {
                name: "acme".into(),
                kind: "http".into(),
                url: "https://acme.test/mcp".into(),
                headers: [("Authorization".to_string(), "Bearer x".to_string())]
                    .into_iter()
                    .collect(),
                ..Default::default()
            },
            Server {
                name: "c7".into(),
                kind: "stdio".into(),
                command: "npx".into(),
                args: vec!["-y".into(), "c7".into()],
                off: true,
                ..Default::default()
            },
        ];
        let after = parse(&render(&before).unwrap()).unwrap();
        assert_eq!(after.len(), 2);
        let c7 = after.iter().find(|s| s.name == "c7").unwrap();
        assert!(c7.off, "un serveur éteint le reste d'une session à l'autre");
        assert_eq!(c7.args, vec!["-y", "c7"]);
        let acme = after.iter().find(|s| s.name == "acme").unwrap();
        assert_eq!(acme.headers.get("Authorization").unwrap(), "Bearer x");
    }

    /// La forme attendue par l'adaptateur, et le piège qu'elle porte : un
    /// processus ne se déclare pas, il s'écrit sans `type`.
    #[test]
    fn un_processus_part_sans_type() {
        let v = shape(&Server {
            name: "c7".into(),
            kind: "stdio".into(),
            command: "npx".into(),
            args: vec!["-y".into()],
            ..Default::default()
        })
        .unwrap();
        assert!(v.get("type").is_none(), "{v}");
        assert_eq!(v["command"], "npx");
        assert!(v["env"].is_array(), "l'adaptateur veut des paires nommées");
    }

    #[test]
    fn une_entree_a_moitie_ecrite_n_est_pas_envoyee() {
        assert!(shape(&Server {
            name: "x".into(),
            kind: "stdio".into(),
            ..Default::default()
        })
        .is_none());
        assert!(shape(&Server {
            name: "x".into(),
            kind: "http".into(),
            ..Default::default()
        })
        .is_none());
    }

    #[test]
    fn un_jeton_se_lit_dans_l_environnement() {
        std::env::set_var("BV_TEST_JETON", "secret");
        assert_eq!(expand("Bearer ${BV_TEST_JETON}"), "Bearer secret");
        assert_eq!(expand("${BV_ABSENT_TEST:-rien}"), "rien");
        assert_eq!(expand("${BV_ABSENT_TEST}"), "");
        // Ce qu'on ne sait pas lire n'est pas mutilé.
        assert_eq!(expand("100$ ${pas-ferme"), "100$ ${pas-ferme");
        std::env::remove_var("BV_TEST_JETON");
    }

    /// La sortie réelle de `claude mcp list`, telle qu'elle est tombée ici.
    #[test]
    fn la_liste_du_moteur_se_lit() {
        let raw = "Checking MCP server health…\n\n\
            claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - \u{2714} Connected\n\
            mongodb-atlas: cmd /c npx -y mongodb-mcp-server - \u{2714} Connected\n\
            cassé: node serveur.js - \u{2718} Failed to connect\n";
        let list = parse_list(raw);
        assert_eq!(list.len(), 3, "{list:?}");
        // Un nom à espaces, une adresse à deux-points : la coupe tient.
        assert_eq!(list[0].name, "claude.ai Gmail");
        assert_eq!(list[0].target, "https://gmailmcp.googleapis.com/mcp/v1");
        assert_eq!(list[0].state, "ok");
        assert_eq!(list[1].target, "cmd /c npx -y mongodb-mcp-server");
        assert_eq!(list[2].state, "ko");
    }

    #[test]
    fn les_couleurs_du_terminal_ne_se_lisent_pas() {
        let raw = "\u{1b}[1mx\u{1b}[0m: node a.js - \u{1b}[32m\u{2714} Connected\u{1b}[0m";
        let list = parse_list(raw);
        assert_eq!(list[0].name, "x");
        assert_eq!(list[0].state, "ok");
    }

    #[test]
    fn un_nom_qui_ne_peut_pas_prefixer_un_outil_est_refuse() {
        assert!(named("mongodb-atlas"));
        assert!(named("claude_docs"));
        assert!(!named(""));
        assert!(!named("deux mots"));
        assert!(!named("point.virgule"));
    }
}
