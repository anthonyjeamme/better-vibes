//! Le ménage de `.better-vibes/`.
//!
//! Trois choses y grossissent sans que personne ne les relise jamais : la
//! sortie des exécutions, les transcriptions des fils qu'on a fermés, et les
//! images collées dans une conversation. Aucune ne part avec le dépôt — elles
//! sont toutes dans `.gitignore` — mais elles restent sur le disque, et au bout
//! de quelques mois le dossier pèse plus que le code.
//!
//! **On n'efface que ce qui ne peut plus servir, et seulement quand c'est
//! vieux.** Les deux conditions, jamais une seule :
//!
//! - une exécution qui a fini il y a deux semaines ne se relira plus — elle
//!   n'a même plus de nom, le souvenir de `runs` est mort avec la session ;
//! - une transcription dont le fil n'est plus dans `conversations.json` ne se
//!   rouvrira plus : fermer un onglet ne se défait pas, et un nouveau fil
//!   reçoit un nouvel identifiant ;
//! - une image collée, elle, **peut être citée ailleurs** : les notes, une
//!   tâche, un document de `docs/`, un fil encore ouvert. Tant qu'un seul texte
//!   la nomme, elle reste — quel que soit son âge.
//!
//! Au démarrage, et à ce moment-là seulement : rien ne tourne encore, donc
//! aucune exécution ne peut être en train d'écrire le journal qu'on retire.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Manager};

use crate::held::held;
use crate::layout::Layout;
use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const DAY: u64 = 24 * 60 * 60;

/// La sortie d'une exécution finie : on la relit le jour même, rarement plus.
const RUNS: Duration = Duration::from_secs(14 * DAY);
/// Une transcription orpheline, ou une image que plus rien ne cite.
const STALE: Duration = Duration::from_secs(30 * DAY);

/// Ce qu'on a retiré, pour le dire dans le journal.
#[derive(Debug, Default, PartialEq)]
pub struct Freed {
    pub files: usize,
    pub bytes: u64,
}

impl Freed {
    fn add(&mut self, path: &Path) {
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(path).is_ok() {
            self.files += 1;
            self.bytes += size;
        }
    }
}

/// Fait le ménage de tous les projets connus, hors du fil principal.
///
/// Un projet sur un disque débranché ne répond pas : ses dossiers n'existent
/// pas, chaque étape rend vide, et on passe au suivant.
pub fn sweep(app: &AppHandle) {
    let roots: Vec<PathBuf> = held(&app.state::<SharedStore>())
        .sorted()
        .into_iter()
        .map(|p| p.path)
        .collect();
    std::thread::spawn(move || {
        for root in roots {
            let freed = purge(&root, SystemTime::now());
            if freed.files > 0 {
                log::info!(
                    "[purge] {} : {} fichiers retirés, {} Mo libérés",
                    root.display(),
                    freed.files,
                    freed.bytes / (1024 * 1024)
                );
            }
        }
    });
}

/// Le ménage d'un projet, à l'instant `now`.
///
/// L'ordre compte : les transcriptions partent **avant** qu'on cherche qui cite
/// les images. Une image que seul un fil fermé nommait n'est plus citée par
/// personne.
pub fn purge(root: &Path, now: SystemTime) -> Freed {
    let base = root.join(DIR);
    let logs = base.join("logs");
    let mut freed = Freed::default();

    let open = open_threads(&base);
    for (path, name) in files(&logs) {
        let stale = |limit| older(&path, now, limit);
        if name.starts_with("run-") && name.ends_with(".log") {
            if stale(RUNS) {
                freed.add(&path);
            }
        } else if let Some(slug) = name
            .strip_prefix("transcript-")
            .and_then(|r| r.strip_suffix(".json"))
        {
            if !open.iter().any(|o| o == slug) && stale(STALE) {
                freed.add(&path);
            }
        }
    }

    let old: Vec<(PathBuf, String)> = files(&base.join("attachments"))
        .into_iter()
        .filter(|(path, _)| older(path, now, STALE))
        .collect();
    if !old.is_empty() {
        let cited = citations(root);
        for (path, name) in old {
            if !cited.contains(&name) {
                freed.add(&path);
            }
        }
    }

    freed
}

/// Les fils ouverts, sous le nom que porte leur transcription.
///
/// `main` en plus : c'est le fil des exécutions, il n'est jamais dans la liste
/// et ne se ferme jamais. Même tirets que `agent::transcript_path`, sans quoi un
/// identifiant exotique ne se reconnaîtrait pas dans son propre fichier.
fn open_threads(base: &Path) -> Vec<String> {
    // Les archives aussi : archiver, c'est ranger sans rien perdre — leur
    // déroulé est tout ce qui reste à relire ou à chercher.
    let read = |name: &str| -> Vec<serde_json::Value> {
        let raw = std::fs::read_to_string(base.join(name)).unwrap_or_default();
        serde_json::from_str(&raw).unwrap_or_default()
    };
    let list: Vec<serde_json::Value> = read("conversations.json").into_iter().chain(read("archived.json")).collect();
    list.iter()
        .filter_map(|c| c.get("id").and_then(|v| v.as_str()))
        .chain(std::iter::once("main"))
        .map(|id| {
            id.chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect()
        })
        .collect()
}

/// Tout le texte qui peut nommer une image collée, mis bout à bout.
///
/// Dans `.better-vibes/` : tout sauf les images elles-mêmes — notes, tâches,
/// captures, transcriptions restantes. Ailleurs : les markdown, où un document
/// pointe `../.better-vibes/attachments/…`. On cherche le **nom du fichier**
/// et pas un chemin : les notes écrivent `attachments/x.png`, un fil
/// `C:\…\x.png`, un document `../…/x.png`, et le nom horodaté est unique.
fn citations(root: &Path) -> String {
    let mut text = String::new();
    read_all(root, root, 0, &mut text);
    text
}

const DEPTH: usize = 8;
const MARKDOWN: [&str; 3] = ["md", "markdown", "mdx"];
/// Ce qui ne contient pas de documentation à nous, et coûterait cher à lire.
const SKIP: [&str; 4] = ["node_modules", "target", ".git", "dist"];

fn read_all(root: &Path, dir: &Path, depth: usize, out: &mut String) {
    if depth > DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let ours = dir.starts_with(root.join(DIR)) || dir.starts_with(Layout::of(root).shared_dir());
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if SKIP.contains(&name.as_str()) || path == root.join(DIR).join("attachments") {
                continue;
            }
            read_all(root, &path, depth + 1, out);
            continue;
        }
        let ext = path
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if ours || MARKDOWN.contains(&ext.as_str()) {
            if let Ok(bytes) = std::fs::read(&path) {
                out.push_str(&String::from_utf8_lossy(&bytes));
                out.push('\n');
            }
        }
    }
}

fn files(dir: &Path) -> Vec<(PathBuf, String)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|e| (e.path(), e.file_name().to_string_lossy().to_string()))
        .collect()
}

/// Un fichier dont on ne sait pas lire la date n'est pas vieux : dans le doute,
/// on garde.
fn older(path: &Path, now: SystemTime, limit: Duration) -> bool {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| now.duration_since(t).ok())
        .is_some_and(|age| age > limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("bv-purge-{name}"));
        let _ = std::fs::remove_dir_all(&root);
        for sub in ["logs", "attachments", "tasks"] {
            std::fs::create_dir_all(root.join(DIR).join(sub)).unwrap();
        }
        std::fs::create_dir_all(root.join("docs")).unwrap();
        root
    }

    fn put(root: &Path, rel: &str, text: &str) -> PathBuf {
        let p = root.join(rel);
        std::fs::write(&p, text).unwrap();
        p
    }

    /// Plutôt que de vieillir les fichiers, on avance l'horloge.
    fn later(days: u64) -> SystemTime {
        SystemTime::now() + Duration::from_secs(days * DAY)
    }

    #[test]
    fn rien_de_recent_ne_part() {
        let root = project("recent");
        put(&root, ".better-vibes/logs/run-1.log", "x");
        put(&root, ".better-vibes/logs/transcript-ferme.json", "[]");
        put(&root, ".better-vibes/attachments/1-image.png", "x");
        assert_eq!(purge(&root, SystemTime::now()).files, 0);
    }

    #[test]
    fn les_executions_partent_apres_deux_semaines() {
        let root = project("runs");
        let run = put(&root, ".better-vibes/logs/run-1.log", "x");
        let service = put(&root, ".better-vibes/logs/tauri-app.log", "x");
        purge(&root, later(10));
        assert!(run.exists());
        purge(&root, later(15));
        assert!(!run.exists());
        assert!(service.exists(), "le journal d'un service déclaré se réécrit, il ne se purge pas");
    }

    #[test]
    fn une_conversation_archivee_garde_son_deroule() {
        let root = project("archives");
        put(&root, ".better-vibes/conversations.json", "[]");
        put(&root, ".better-vibes/archived.json", r#"[{"id":"rangee","title":"x","archivedAt":"2026-01-01T00:00:00Z"}]"#);
        let kept = put(&root, ".better-vibes/logs/transcript-rangee.json", "[]");
        purge(&root, later(365));
        assert!(kept.exists());
    }

    #[test]
    fn une_transcription_ouverte_reste() {
        let root = project("fils");
        put(&root, ".better-vibes/conversations.json", r#"[{"id":"ouvert"}]"#);
        let open = put(&root, ".better-vibes/logs/transcript-ouvert.json", "[]");
        let main = put(&root, ".better-vibes/logs/transcript-main.json", "[]");
        let closed = put(&root, ".better-vibes/logs/transcript-ferme.json", "[]");
        purge(&root, later(31));
        assert!(open.exists());
        assert!(main.exists());
        assert!(!closed.exists());
    }

    #[test]
    fn une_image_citee_reste_quel_que_soit_son_age() {
        let root = project("images");
        put(&root, ".better-vibes/notes.md", "- bug ![](attachments/1-note.png)");
        put(&root, ".better-vibes/tasks/t.md", "voir attachments/2-tache.png");
        put(&root, "docs/x.md", "![](../.better-vibes/attachments/3-doc.png)");
        put(&root, ".better-vibes/conversations.json", r#"[{"id":"ouvert"}]"#);
        put(
            &root,
            ".better-vibes/logs/transcript-ouvert.json",
            r#"[{"text":"C:\\p\\.better-vibes\\attachments\\4-fil.png"}]"#,
        );
        put(
            &root,
            ".better-vibes/logs/transcript-ferme.json",
            r#"[{"text":"C:\\p\\.better-vibes\\attachments\\5-ferme.png"}]"#,
        );
        for n in ["1-note", "2-tache", "3-doc", "4-fil", "5-ferme", "6-seule"] {
            put(&root, &format!(".better-vibes/attachments/{n}.png"), "x");
        }
        purge(&root, later(31));
        let left = |n: &str| root.join(DIR).join("attachments").join(format!("{n}.png")).exists();
        assert!(left("1-note") && left("2-tache") && left("3-doc") && left("4-fil"));
        assert!(!left("5-ferme"), "seul un fil fermé la citait, et il est parti avant");
        assert!(!left("6-seule"));
    }
}
