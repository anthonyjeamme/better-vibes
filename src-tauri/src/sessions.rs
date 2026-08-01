//! Retrouver les conversations déjà tenues dans ce dossier.
//!
//! C'est le `claude --resume` qu'on voulait supprimer — sauf qu'on l'avait
//! supprimé en cessant de s'en servir, pas en le remplaçant. Les sessions
//! existent, sur le disque, et rien ne permettait de les rouvrir.
//!
//! **On lit le stockage de Claude Code, on n'y écrit jamais.** C'est un format
//! interne : il peut changer sans prévenir, donc toute lecture qui échoue rend
//! une liste vide plutôt qu'une erreur. Perdre la liste est un désagrément ;
//! bloquer l'ouverture d'un onglet serait une panne.

use serde::Serialize;

use crate::projects::SharedStore;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastSession {
    /// L'identifiant de session, qui est aussi le nom du fichier.
    pub id: String,
    /// Dernière activité, prise sur le fichier — donc gratuite.
    pub started: String,
    /// Le nom que Claude Code a donné à la session, quand il en a donné un.
    pub title: String,
    /// Le début du premier message humain — de quoi la reconnaître.
    pub preview: String,
    /// Taille du fil, en octets. Gratuite, et c'est le repère qui distingue
    /// une grosse session de travail d'un échange de deux messages.
    pub size: u64,
    /// D'où la session vient : `"cli"` pour le terminal, `"sdk"` pour ce que
    /// nous créons via l'adaptateur ACP.
    ///
    /// La distinction n'est pas cosmétique : `claude --resume` ne montre **que**
    /// les sessions du terminal. Sans ce repère, la liste d'ici et celle de
    /// là-bas semblent se contredire alors qu'elles filtrent différemment.
    pub origin: String,
    /// À quoi le fil a servi, **de notre point de vue** : `"conversation"` pour
    /// un échange, `"work"` pour un fil d'exécution — résolution de tâche,
    /// séance, titrage.
    ///
    /// Un fil d'exécution n'a pas d'interlocuteur et on n'y revient pas : le
    /// proposer à la reprise n'aide personne, ça allonge la liste et ça noie
    /// les vraies conversations. Vide quand le fil ne vient pas de nous — on
    /// ne présume pas de ce qu'un fil du terminal était.
    pub kind: String,
}

/// L'encodage d'un chemin en nom de dossier, tel que Claude Code le fait :
/// tout ce qui n'est ni lettre ni chiffre ni tiret devient un tiret.
pub fn encode(path: &std::path::Path) -> String {
    path.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect()
}

pub fn home() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
}

/// Combien de lignes on accepte de lire dans un fichier de session.
///
/// Un fil de travail fait des dizaines de mégaoctets. On n'a besoin que du
/// titre et du premier message : les lire en entier pour ça coûterait des
/// secondes par session, et **la date vient du système de fichiers**, pas du
/// contenu.
const MAX_LINES: usize = 400;

/// De quoi reconnaître une session, sans la lire en entier.
fn describe(path: &std::path::Path) -> Option<PastSession> {
    use std::io::BufRead;

    let id = path.file_stem()?.to_string_lossy().to_string();

    // Dernière activité : gratuite, et c'est celle qu'on veut — « il y a 3 h »
    // parle de la dernière fois qu'on y a touché, pas du premier message.
    let meta = path.metadata().ok();
    let started = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis().to_string())
        .unwrap_or_default();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);

    let file = std::fs::File::open(path).ok()?;
    let mut preview = String::new();
    let mut title = String::new();
    let mut origin = String::new();

    for line in std::io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .take(MAX_LINES)
    {
        if !title.is_empty() && !preview.is_empty() {
            break;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        match v.get("type").and_then(|t| t.as_str()) {
            // Claude Code nomme lui-même ses sessions : autant s'en servir
            // plutôt que d'en fabriquer un de notre côté.
            Some("ai-title") => {
                if let Some(t) = v.get("aiTitle").and_then(|t| t.as_str()) {
                    title = t.trim().to_string();
                }
                continue;
            }
            Some("user") => {}
            _ => continue,
        }
        if !preview.is_empty() {
            continue;
        }

        // Le contenu est parfois une chaîne, parfois une liste de blocs.
        let content = v.pointer("/message/content");
        let text = match content {
            Some(serde_json::Value::String(s)) => s.clone(),
            Some(serde_json::Value::Array(items)) => items
                .iter()
                .find_map(|b| b.get("text").and_then(|t| t.as_str()))
                .unwrap_or_default()
                .to_string(),
            _ => String::new(),
        };

        let text = text.trim();
        // Les messages injectés par l'outillage ne décrivent pas la session.
        if text.is_empty() || text.starts_with('<') {
            continue;
        }
        preview = text.chars().take(160).collect();
        if let Some(e) = v.get("entrypoint").and_then(|e| e.as_str()) {
            origin = if e.starts_with("sdk") { "sdk" } else { "cli" }.to_string();
        }
    }

    (!preview.is_empty() || !title.is_empty()).then_some(PastSession {
        id,
        started,
        title,
        preview,
        size,
        origin,
        kind: String::new(),
    })
}

/// Les sessions tenues dans le dossier du projet, la plus récente d'abord.
///
/// **`async` obligatoire.** Une commande synchrone s'exécute sur le fil
/// principal : parcourir des fichiers de plusieurs mégaoctets y gèle toute
/// l'interface. C'est le quatrième endroit où ce piège nous coûte.
#[tauri::command]
pub async fn sessions_list(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<PastSession>, String> {
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    let kinds = crate::acp::session_kinds(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let mut list = scan(&root);
        for s in &mut list {
            s.kind = kinds.get(&s.id).cloned().unwrap_or_default();
        }
        list
    })
    .await
    .map_err(|e| format!("reading the sessions was interrupted: {e}"))
}

fn scan(root: &std::path::Path) -> Vec<PastSession> {
    let Some(projects) = home().map(|h| h.join(".claude").join("projects")) else {
        return Vec::new();
    };
    let Ok(dirs) = std::fs::read_dir(&projects) else {
        return Vec::new();
    };

    // **Les sous-dossiers comptent.** Claude Code range une session par le
    // dossier d'où elle a été lancée : les gros fils de travail d'un projet
    // vivent souvent dans `app/` ou `game/`, pas à sa racine. Ne regarder que
    // la racine les rendait invisibles — c'est ce qui manquait à la liste.
    let prefix = encode(root);
    let mut out: Vec<PastSession> = dirs
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            let Some(name) = p.file_name().map(|n| n.to_string_lossy().to_string()) else {
                return false;
            };
            name == prefix || name.starts_with(&format!("{prefix}-"))
        })
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.filter_map(Result::ok).map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .filter_map(|p| describe(&p))
        .collect();

    out.sort_by(|a, b| b.started.cmp(&a.started));
    out
}

/// Fenêtre lue depuis la fin du fichier.
///
/// C'est tout l'enjeu : un fil de travail fait quatre-vingt-dix mégaoctets, et
/// on n'en veut que la fin. On se place à `taille - FENÊTRE` et on lit à partir
/// de là — le coût ne dépend donc plus de la taille du fil.
const TAIL_WINDOW: u64 = 1_000_000;

/// Si la fenêtre n'a rien donné — un seul message énorme peut la remplir — on
/// réessaie une fois, plus large, et on s'arrête là.
const TAIL_RETRY: u64 = 8_000_000;

fn find_session(root: &std::path::Path, id: &str) -> Option<std::path::PathBuf> {
    let projects = home()?.join(".claude").join("projects");
    let prefix = encode(root);
    std::fs::read_dir(&projects)
        .ok()?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .is_some_and(|n| n == prefix || n.starts_with(&format!("{prefix}-")))
        })
        .map(|d| d.join(format!("{id}.jsonl")))
        .find(|p| p.is_file())
}

/// Traduit une ligne du journal en entrée de déroulé, à notre format.
fn to_entries(v: &serde_json::Value, out: &mut Vec<serde_json::Value>) {
    use serde_json::json;

    match v.get("type").and_then(|t| t.as_str()) {
        Some("user") => {
            let text = match v.pointer("/message/content") {
                Some(serde_json::Value::String(s)) => s.clone(),
                Some(serde_json::Value::Array(items)) => items
                    .iter()
                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => String::new(),
            };
            let text = text.trim();
            // Ce que l'outillage injecte n'a pas été dit par l'humain.
            if !text.is_empty() && !text.starts_with('<') {
                out.push(json!({ "kind": "user", "text": text }));
            }
        }
        Some("assistant") => {
            let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else {
                return;
            };
            for b in blocks {
                match b.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                            if !t.trim().is_empty() {
                                out.push(json!({ "kind": "agent", "text": t }));
                            }
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = b.get("thinking").and_then(|t| t.as_str()) {
                            if !t.trim().is_empty() {
                                out.push(json!({ "kind": "thought", "text": t }));
                            }
                        }
                    }
                    Some("tool_use") => {
                        let name = b.get("name").and_then(|t| t.as_str()).unwrap_or("outil");
                        let id = b.get("id").and_then(|t| t.as_str()).unwrap_or("");
                        out.push(json!({
                            "kind": "tool", "id": id, "title": name, "status": "completed"
                        }));
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn read_tail(path: &std::path::Path, window: u64, limit: usize) -> Vec<serde_json::Value> {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(window);
    if file.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }

    let mut buf = String::new();
    // Une fenêtre coupe au milieu d'un caractère : on lit en octets et on
    // ignore ce qui n'est pas de l'UTF-8 valide plutôt que d'échouer.
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return Vec::new();
    }
    buf.push_str(&String::from_utf8_lossy(&raw));

    let mut lines: Vec<&str> = buf.lines().collect();
    // La première ligne est tronquée dès qu'on n'a pas commencé au début.
    if from > 0 && !lines.is_empty() {
        lines.remove(0);
    }

    let mut out = Vec::new();
    for line in lines {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            to_entries(&v, &mut out);
        }
    }
    if out.len() > limit {
        out.drain(..out.len() - limit);
    }
    out
}

/// La fin d'une conversation reprise, pour la montrer à l'écran.
///
/// `session/load` rend sa mémoire à l'agent mais ne rejoue rien : sans ça, on
/// reprend un fil et l'écran reste vide alors qu'il se souvient de tout.
#[tauri::command]
pub async fn session_tail(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    session_id: String,
    limit: usize,
) -> Result<Vec<serde_json::Value>, String> {
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = find_session(&root, &session_id) else {
            return Vec::new();
        };
        let first = read_tail(&path, TAIL_WINDOW, limit);
        if first.is_empty() {
            read_tail(&path, TAIL_RETRY, limit)
        } else {
            first
        }
    })
    .await
    .map_err(|e| format!("lecture du fil interrompue : {e}"))
}

/// Supprime une session du disque.
///
/// C'est la seule écriture qu'on s'autorise dans le stockage de Claude Code, et
/// elle est toujours **demandée explicitement** — jamais une conséquence
/// secondaire d'autre chose. Le dossier annexe part avec : le laisser derrière
/// ferait un orphelin que plus rien ne rattache.
#[tauri::command]
pub async fn session_delete(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    session_id: String,
) -> Result<(), String> {
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Err(format!("unknown project: {project_id}"));
    };
    // Un identifiant de session est un UUID : rien d'autre ne doit passer.
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("identifier refused".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = find_session(&root, &session_id) else {
            return Err("session introuvable".to_string());
        };
        std::fs::remove_file(&path).map_err(|e| format!("suppression impossible : {e}"))?;
        // `<id>/` contient les résultats d'outils et les sous-agents.
        let _ = std::fs::remove_dir_all(path.with_extension(""));
        Ok(())
    })
    .await
    .map_err(|e| format!("deletion was interrupted: {e}"))?
}
