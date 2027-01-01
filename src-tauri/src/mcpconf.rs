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
//! `agent.rs` — et ce qui est écrit là est exactement ce que l'agent reçoit.
//!
//! **Un secret n'a pas sa place dans un fichier versionné.** Une valeur écrite
//! `${JETON}` est lue dans l'environnement de l'application au lancement : la
//! clé reste dehors, le dépôt ne porte que son nom.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::layout::Layout;
use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "mcp.json";

/// Le nom de l'atelier, qui ne se prête pas.
///
/// Le moteur range les serveurs par nom : un homonyme prendrait la place du
/// nôtre, c'est-à-dire des services, des commandes et des tâches. Refusé à
/// l'écriture ici, écarté à l'ouverture de la session dans `agent.rs`.
pub const OURS: &str = "better-vibes";

/// Un serveur, à plat — la forme que l'écran manipule.
///
/// Les deux natures vivent dans la même structure, les champs de l'autre
/// laissés vides. Deux structures auraient obligé à choisir avant de savoir :
/// on tape une adresse, on se ravise, on tape une commande, et rien de ce qu'on
/// avait écrit ne doit disparaître en chemin.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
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
    let (shared, mine) = layers(store, project_id)?;
    Ok(merged(shared, mine))
}

/// Les serveurs du dépôt et ceux du poste. Projet à l'ancienne : tout est dans
/// les seconds.
fn layers(store: &SharedStore, project_id: &str) -> Result<(Vec<Server>, Vec<Server>), String> {
    let at = Layout::of(&crate::projects::root_of(store, project_id)?);
    let read = |p: PathBuf| parse(&std::fs::read_to_string(p).unwrap_or_default());
    Ok((
        if at.split() { read(at.shared_dir().join(FILE))? } else { Vec::new() },
        read(at.personal_dir().join(FILE))?,
    ))
}

/// Une entrée du poste remplace celle du dépôt en entier : mêler l'adresse de
/// l'une et les clés de l'autre enverrait un secret au mauvais serveur.
fn merged(shared: Vec<Server>, mine: Vec<Server>) -> Vec<Server> {
    let mut out: Vec<Server> =
        shared.into_iter().filter(|s| !mine.iter().any(|m| m.name == s.name)).chain(mine.iter().cloned()).collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Ce qu'on passe à l'agent à l'ouverture d'une session, quel que soit son
/// fournisseur : la brique le met à la forme de chacun.
///
/// Un serveur éteint, sans commande ou sans adresse ne part pas : une entrée à
/// moitié écrite ferait échouer l'ouverture de la session entière, et c'est la
/// conversation tout entière qui n'existerait plus.
pub fn servers(store: &SharedStore, project_id: &str) -> Vec<agents::McpServer> {
    match load(store, project_id) {
        // Un serveur qui demande une clé du coffre n'est que pour l'agent
        // autonome que l'humain a validé avec (`granted`).
        Ok(list) => list.iter().filter(|s| !s.off && keys_of(s).is_empty()).filter_map(shape).collect(),
        Err(e) => {
            log::warn!("[mcp] {e} — l'agent n'aura que l'atelier");
            Vec::new()
        }
    }
}

const SECRET: &str = "${secret:";

/// Les clés du coffre qu'un serveur demande, écrites `${secret:nom}`.
pub fn keys_of(s: &Server) -> Vec<String> {
    let all = [&s.command, &s.url].into_iter().chain(&s.args).chain(s.env.values()).chain(s.headers.values());
    all.flat_map(|v| v.split(SECRET).skip(1).filter_map(|r| r.split_once('}')).map(|(name, _)| name.to_string()))
        .collect()
}

/// Une clé ne va que dans un en-tête, vers une adresse chiffrée : dans une
/// commande ou une adresse, elle finirait dans une liste de processus ou un
/// journal.
pub fn keys_safe(s: &Server) -> Result<(), String> {
    let headers = Server { headers: s.headers.clone(), ..Default::default() };
    if keys_of(s).len() != keys_of(&headers).len() {
        return Err(format!("serveur MCP {} : une clé du coffre ne va que dans `headers`", s.name));
    }
    if !keys_of(s).is_empty() && !crate::agentfile::safe_url(&s.url) {
        return Err(format!("serveur MCP {} : il faut une adresse https", s.name));
    }
    Ok(())
}

/// Les serveurs d'un agent autonome, tels que l'humain les a validés, leurs
/// clés lues au dernier moment.
pub fn granted(project_id: &str, servers: &[Server]) -> Result<Vec<agents::McpServer>, String> {
    let mut out = vec![];
    for s in servers {
        keys_safe(s)?;
        let mut s = s.clone();
        for v in s.headers.values_mut() {
            while let Some((before, rest)) = v.split_once(SECRET) {
                let (name, after) = rest.split_once('}').ok_or("clé mal écrite dans mcp.json")?;
                let key = crate::secrets::read(project_id, &crate::agentfile::slot(name))
                    .map_err(|_| format!("la clé « {name} » n'est pas dans les réglages du projet"))?;
                if key.contains(SECRET) {
                    return Err(format!("la clé « {name} » est invalide"));
                }
                *v = format!("{before}{key}{after}");
            }
        }
        out.extend(shape(&s));
    }
    Ok(out)
}

fn shape(s: &Server) -> Option<agents::McpServer> {
    let pairs = |m: &BTreeMap<String, String>| {
        m.iter().map(|(k, v)| (k.clone(), expand(v))).collect::<Vec<_>>()
    };
    if s.kind == "http" || s.kind == "sse" {
        let url = expand(s.url.trim());
        if url.is_empty() {
            return None;
        }
        return Some(agents::McpServer {
            name: s.name.clone(),
            transport: agents::McpTransport::Http { url, headers: pairs(&s.headers) },
        });
    }
    let command = expand(s.command.trim());
    if command.is_empty() {
        return None;
    }
    Some(agents::McpServer {
        name: s.name.clone(),
        transport: agents::McpTransport::Stdio {
            command,
            args: s.args.iter().map(|a| expand(a)).collect(),
            env: pairs(&s.env),
        },
    })
}

// --------------------------------------------------------- ce que le moteur a
//
// Les serveurs que Claude Code ou Codex tiennent dans leur propre
// configuration. Toute la langue de chaque moteur est dans la brique
// (`agents::engine`) ; ici on ne fait que trouver le moteur et lui passer le
// geste. `provider` absent vaut `claude` : c'était le seul avant.

use agents::engine::{Engine, Known, NewServer};

/// Isoler l'arbre du moteur et le tuer en entier, comme pour les agents.
struct EngineProcs;

impl agents::Procs for EngineProcs {
    fn prepare(&self, cmd: &mut std::process::Command) {
        crate::jobs::isolate(cmd);
    }
    fn adopt(&self, child: &std::process::Child) {
        crate::jobs::adopt(child);
    }
    fn kill(&self, mut child: std::process::Child) {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn cli(engine: Engine) -> Result<agents::engine::Cli, String> {
    let launcher = match engine {
        Engine::Claude => agents::Launcher {
            program: crate::agent::claude_exe()
                .ok_or("Claude Code est introuvable sur cette machine.".to_string())?,
            args: vec![],
            env: vec![],
        },
        Engine::Codex => crate::agent::codex_launcher()
            .ok_or("Codex est introuvable sur cette machine.".to_string())?,
    };
    Ok(agents::engine::Cli { launcher, procs: std::sync::Arc::new(EngineProcs) })
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// Codex est-il là ? L'écran ne propose son onglet qu'à cette condition.
#[tauri::command(async)]
pub fn codex_installed() -> bool {
    crate::agent::codex_launcher().is_some()
}

/// Les serveurs écrits dans les fichiers du moteur, **tout de suite**, sans
/// état : la liste s'affiche pendant que le moteur vérifie, et sa réponse la
/// remplace quand elle arrive. Incomplet par construction pour Claude : les
/// connecteurs d'un compte claude.ai ne sont dans aucun fichier d'ici.
#[tauri::command(async)]
pub fn mcp_engine_files(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    provider: Option<String>,
) -> Result<Vec<Known>, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    Ok(agents::engine::files(Engine::from_id(provider.as_deref()), &root, &home()))
}

/// Ce que le moteur tient, **d'après lui**. Ça coûte — Claude ouvre chaque
/// serveur pour savoir s'il répond — d'où l'appel à l'ouverture du panneau et
/// nulle part ailleurs. L'atelier n'y figure pas : on le passe nous-mêmes à
/// chaque session.
#[tauri::command]
pub async fn mcp_engine_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    provider: Option<String>,
) -> Result<Vec<Known>, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    let engine = Engine::from_id(provider.as_deref());
    tauri::async_runtime::spawn_blocking(move || agents::engine::list(engine, &cli(engine)?, &root))
        .await
        .map_err(|e| format!("lecture interrompue : {e}"))?
}

/// Les trois gestes que le moteur offre sur un serveur qu'il tient : `login`,
/// `logout`, `remove`. Aucun n'est de nous : on appelle sa commande.
#[tauri::command]
pub async fn mcp_engine_do(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    action: String,
    name: String,
    provider: Option<String>,
) -> Result<String, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    let engine = Engine::from_id(provider.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        agents::engine::act(engine, &cli(engine)?, &root, &action, &name)
    })
    .await
    .map_err(|e| format!("geste interrompu : {e}"))?
}

/// Ajoute un serveur **chez le moteur**, par la commande qu'on taperait. On
/// n'écrit pas dans ses fichiers : il sait où ranger et quoi refuser.
///
/// Portée `local` (ce projet) ou `user` (partout) pour Claude ; Codex n'en a
/// qu'une, la machine.
#[tauri::command]
pub async fn mcp_engine_add(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    server: Server,
    scope: String,
    provider: Option<String>,
) -> Result<String, String> {
    let root = crate::projects::root_of(&store, &project_id)?;
    let engine = Engine::from_id(provider.as_deref());
    let new = NewServer {
        name: server.name,
        kind: server.kind,
        command: server.command,
        args: server.args,
        env: server.env.into_iter().collect(),
        url: server.url,
        headers: server.headers.into_iter().collect(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        agents::engine::add(engine, &cli(engine)?, &root, &new, &scope)
    })
    .await
    .map_err(|e| format!("ajout interrompu : {e}"))?
}

// ------------------------------------------------------------------- commands

#[tauri::command(async)]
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
#[tauri::command(async)]
pub fn mcp_servers_write(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    servers: Vec<Server>,
) -> Result<Vec<Server>, String> {
    let at = Layout::of(&crate::projects::root_of(&store, &project_id)?);
    // Relecture avant écriture : on ne remplace pas ce qu'on n'a pas su lire.
    let (shared, mine) = layers(&store, &project_id)?;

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

    let put = |dir: PathBuf, before: &[Server], after: &[Server]| -> Result<(), String> {
        if before == after {
            return Ok(());
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("création impossible : {e}"))?;
        crate::fsx::write_atomic(dir.join(FILE), render(after)?).map_err(|e| format!("écriture impossible : {e}"))
    };
    if at.split() {
        // Chacun retourne dans son fichier ; un nouveau va au dépôt.
        let (here, there): (Vec<Server>, Vec<Server>) =
            clean.iter().cloned().partition(|s| mine.iter().any(|m| m.name == s.name));
        let listed = |s: &&Server| clean.iter().any(|c| c.name == s.name);
        let covered = shared.iter().filter(|s| mine.iter().any(|m| m.name == s.name)).filter(listed).cloned();
        let mut there: Vec<Server> = there.into_iter().chain(covered).collect();
        there.sort_by(|a, b| a.name.cmp(&b.name));
        put(at.shared_dir(), &shared, &there)?;
        put(at.personal_dir(), &mine, &here)?;
    } else {
        put(at.personal_dir(), &mine, &clean)?;
    }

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
    fn une_cle_du_coffre_ne_sort_pas_des_en_tetes() {
        let mut s = Server { name: "v3".into(), kind: "http".into(), url: "https://a/mcp".into(), ..Default::default() };
        assert!(keys_safe(&s).is_ok() && keys_of(&s).is_empty());
        s.headers.insert("Authorization".into(), "Bearer ${secret:v3-admin}".into());
        assert_eq!(keys_of(&s), ["v3-admin"]);
        assert!(keys_safe(&s).is_ok());
        assert!(keys_safe(&Server { url: "http://exemple.fr".into(), ..s.clone() }).is_err());
        assert!(keys_safe(&Server { url: "https://a/${secret:v3-admin}".into(), ..s.clone() }).is_err());
        s.env.insert("K".into(), "${secret:v3-admin}".into());
        assert!(keys_safe(&s).is_err());
    }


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

    /// Ce qui part vers la session : un processus garde sa commande, ses
    /// arguments et son environnement, valeurs lues dans l'environnement.
    #[test]
    fn un_processus_part_avec_sa_commande() {
        std::env::set_var("BV_TEST_SHAPE", "v");
        let s = shape(&Server {
            name: "c7".into(),
            kind: "stdio".into(),
            command: "npx".into(),
            args: vec!["-y".into()],
            env: [("K".to_string(), "${BV_TEST_SHAPE}".to_string())].into_iter().collect(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            s.transport,
            agents::McpTransport::Stdio {
                command: "npx".into(),
                args: vec!["-y".into()],
                env: vec![("K".into(), "v".into())],
            }
        );
        std::env::remove_var("BV_TEST_SHAPE");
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

    #[test]
    fn un_nom_qui_ne_peut_pas_prefixer_un_outil_est_refuse() {
        assert!(named("mongodb-atlas"));
        assert!(named("claude_docs"));
        assert!(!named(""));
        assert!(!named("deux mots"));
        assert!(!named("point.virgule"));
    }
}
