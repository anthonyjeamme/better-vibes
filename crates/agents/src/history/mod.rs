//! Ce que les fournisseurs gardent sur le disque : leurs sessions passées.
//!
//! Claude Code range ses sessions sous `~/.claude/projects/<dossier encodé>/`,
//! Codex sous `~/.codex/sessions/AAAA/MM/JJ/rollout-…-<id>.jsonl`. Deux formats
//! internes, qui peuvent changer sans prévenir : **on lit, on n'écrit jamais**
//! (sauf la suppression qu'un humain demande), et toute lecture qui échoue rend
//! une liste vide plutôt qu'une erreur. Perdre la liste est un désagrément ;
//! empêcher un onglet de s'ouvrir serait une panne.
//!
//! Ce module ne connaît ni Tauri ni l'application : on lui donne les dossiers
//! (`Homes`), la racine du projet, et il rend des données.

pub mod claude;
pub mod codex;
pub mod usage;

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

pub const CLAUDE: &str = "claude";
pub const CODEX: &str = "codex";

/// Où chaque fournisseur range ses sessions.
#[derive(Debug, Clone, Default)]
pub struct Homes {
    /// `~/.claude`
    pub claude: Option<PathBuf>,
    /// `~/.codex`, ou `CODEX_HOME`.
    pub codex: Option<PathBuf>,
}

impl Homes {
    /// Les dossiers de cette machine, lus dans l'environnement.
    pub fn detect() -> Self {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);
        let codex = std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
            .or_else(|| home.as_ref().map(|h| h.join(".codex")));
        Homes { claude: home.map(|h| h.join(".claude")), codex }
    }
}

/// Une session passée, assez pour la reconnaître.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Past {
    pub id: String,
    /// `claude` ou `codex`.
    pub provider: String,
    /// Dernière activité, en millisecondes depuis l'époque (en texte).
    pub started: String,
    /// Le titre que le fournisseur lui a donné, vide s'il n'en donne pas.
    pub title: String,
    /// Le début du premier message humain.
    pub preview: String,
    /// La taille du fichier, en octets.
    pub size: u64,
    /// `sdk` pour ce que l'atelier a lancé, `cli` pour le terminal.
    pub origin: String,
    /// Le dossier d'où la session a été lancée, **absolu**.
    pub cwd: String,
}

/// Ce que l'atelier glisse devant chaque message, pour l'écarter à la relecture.
///
/// `opening` est le début de la situation (`situation::OPENING` côté
/// application) : les anciens messages la portaient collée devant le texte.
/// Les récents l'envoient en morceau à part, terminé par `\n---`.
#[derive(Debug, Clone, Copy)]
pub struct Context<'a> {
    pub opening: &'a str,
}

impl Context<'_> {
    pub fn is_context(&self, part: &str) -> bool {
        let p = part.trim_start();
        !self.opening.is_empty() && p.starts_with(self.opening)
    }

    /// Ce que l'humain a tapé, à partir des morceaux d'un message.
    pub fn spoken(&self, parts: &[&str]) -> String {
        // Un premier morceau terminé par `---` et suivi d'autre chose est le
        // contexte envoyé à part : c'est notre propre forme d'envoi.
        let parts: Vec<&str> = match parts {
            [head, rest @ ..] if !rest.is_empty() && head.trim_end().ends_with("\n---") => {
                rest.to_vec()
            }
            _ => parts.to_vec(),
        };
        // Un seul morceau peut être l'ancienne forme, contexte et message collés :
        // on le garde entier pour le couper au séparateur plus bas. Plusieurs
        // morceaux : celui du contexte s'écarte en entier.
        let text = match parts.as_slice() {
            [one] => one.to_string(),
            many => many
                .iter()
                .filter(|t| !self.is_context(t))
                .copied()
                .collect::<Vec<_>>()
                .join("\n"),
        };
        if !self.is_context(&text) {
            return text;
        }
        const SEP: &str = "\n---\n\n";
        text.rfind(SEP)
            .map(|i| text[i + SEP.len()..].to_string())
            .unwrap_or_default()
    }
}

/// Le chemin de `cwd` relatif à `root`, en `/` — `None` s'il en sort.
///
/// Sous Windows la casse ne compte pas, et elle varie pour de vrai : `c:\` tapé
/// au terminal, `C:\` dans la liste des projets. On compare donc composant par
/// composant, sans elle.
pub fn relative(root: &Path, cwd: &Path) -> Option<String> {
    let name = |c: std::path::Component| {
        let s = c.as_os_str().to_string_lossy().to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    let mut rest = cwd.components();
    for part in root.components() {
        if name(rest.next()?) != name(part) {
            return None;
        }
    }
    Some(
        rest.map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

/// La fenêtre lue depuis la fin d'un fichier : un fil de travail pèse des
/// dizaines de méga-octets, et on n'en veut que la fin.
pub const TAIL_WINDOW: u64 = 1_000_000;
/// Si la fenêtre n'a rien donné — un seul gros message peut la remplir — on
/// réessaie une fois, plus large, et on s'arrête là.
pub const TAIL_RETRY: u64 = 8_000_000;

/// Les lignes brutes de la fin du fichier.
pub fn raw_tail(path: &Path, window: u64) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(window);
    if file.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return Vec::new();
    }
    // Une fenêtre coupe au milieu d'un caractère : on lit des octets et on
    // ignore ce qui n'est pas de l'UTF-8 valide plutôt que d'échouer.
    let text = String::from_utf8_lossy(&raw);
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    // Coupée en son milieu dès qu'on n'a pas commencé au début du fichier.
    if from > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

/// La fin du fichier, élargie une fois si la première fenêtre ne dit rien.
fn tail_lines(path: &Path) -> Vec<String> {
    let lines = raw_tail(path, TAIL_WINDOW);
    if lines.is_empty() {
        raw_tail(path, TAIL_RETRY)
    } else {
        lines
    }
}

fn modified_ms(meta: Option<&std::fs::Metadata>) -> String {
    meta.and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis().to_string())
        .unwrap_or_default()
}

// ------------------------------------------------------------- les deux réunis

/// Les sessions des deux fournisseurs tenues dans ce projet (sous-dossiers
/// compris), de la plus récente à la plus ancienne.
pub fn list(homes: &Homes, root: &Path, ctx: Context) -> Vec<Past> {
    let mut out = Vec::new();
    if let Some(h) = &homes.claude {
        out.extend(claude::list(h, root, ctx));
    }
    if let Some(h) = &homes.codex {
        out.extend(codex::list(h, root, ctx));
    }
    out.sort_by(|a, b| {
        b.started
            .parse::<u128>()
            .unwrap_or(0)
            .cmp(&a.started.parse::<u128>().unwrap_or(0))
    });
    out
}

/// Le fichier d'une session, chez le fournisseur donné.
pub fn find(homes: &Homes, provider: &str, root: &Path, id: &str) -> Option<PathBuf> {
    match provider {
        CODEX => codex::find(homes.codex.as_ref()?, id),
        _ => claude::find(homes.claude.as_ref()?, root, id),
    }
}

/// Le fichier d'une session et son fournisseur, sans savoir lequel d'avance.
/// Les identifiants ne se recouvrent pas : Claude nomme en UUID v4, Codex en
/// UUID v7, et le fichier est cherché là où chacun range.
pub fn locate(homes: &Homes, root: &Path, id: &str) -> Option<(&'static str, PathBuf)> {
    find(homes, CLAUDE, root, id)
        .map(|p| (CLAUDE, p))
        .or_else(|| find(homes, CODEX, root, id).map(|p| (CODEX, p)))
}

/// La session a-t-elle été écrite ?
pub fn exists(homes: &Homes, provider: &str, root: &Path, id: &str) -> bool {
    find(homes, provider, root, id).is_some()
}

/// Le dossier d'où la session a été lancée, lu dans son propre fichier.
pub fn cwd(homes: &Homes, provider: &str, root: &Path, id: &str) -> Option<PathBuf> {
    let path = find(homes, provider, root, id)?;
    match provider {
        CODEX => codex::cwd(&path),
        _ => claude::cwd(&path),
    }
}

/// Le dernier tour de cette session s'est-il arrêté en plein milieu ?
pub fn ended_mid_turn(homes: &Homes, provider: &str, root: &Path, id: &str) -> bool {
    let Some(path) = find(homes, provider, root, id) else {
        return false;
    };
    let lines = tail_lines(&path);
    match provider {
        CODEX => codex::mid_turn(&lines),
        _ => claude::mid_turn(&lines),
    }
}

/// La fin d'une session, en entrées de fil (`user`, `agent`, `thought`,
/// `tool`) — ce que l'écran montre d'un fil qu'on reprend.
pub fn tail(homes: &Homes, root: &Path, id: &str, limit: usize, ctx: Context) -> Vec<Value> {
    let Some((provider, path)) = locate(homes, root, id) else {
        return Vec::new();
    };
    let read = |window| {
        let mut out = Vec::new();
        let lines = raw_tail(&path, window);
        match provider {
            CODEX => codex::entries(&lines, ctx, &mut out),
            _ => {
                for l in &lines {
                    if let Ok(v) = serde_json::from_str::<Value>(l) {
                        claude::to_entries(&v, ctx, &mut out);
                    }
                }
            }
        }
        if out.len() > limit {
            out.drain(..out.len() - limit);
        }
        out
    };
    let first = read(TAIL_WINDOW);
    if first.is_empty() {
        read(TAIL_RETRY)
    } else {
        first
    }
}

/// Le contexte relu au dernier appel, et quand ce dernier appel a eu lieu (en
/// millisecondes depuis l'époque). `(0, 0)` si rien n'est trouvé.
pub fn weigh(homes: &Homes, root: &Path, id: &str) -> (u64, i64) {
    let Some((provider, path)) = locate(homes, root, id) else {
        return (0, 0);
    };
    let lines = raw_tail(&path, TAIL_WINDOW);
    match provider {
        CODEX => codex::weigh(&lines),
        _ => claude::weigh(&lines),
    }
}

/// Un passage trouvé dans un fil.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub id: String,
    pub provider: String,
    /// Le passage, recadré autour de ce qu'on cherchait.
    pub snippet: String,
    /// `user` ou `agent` : qui l'a dit.
    pub who: String,
}

/// Où commence `needle` dans `hay`, en caractères, sans tenir compte de la
/// casse. `needle` arrive déjà en minuscules.
pub fn find_folded(hay: &[char], needle: &[char]) -> Option<usize> {
    let fold = |c: char| c.to_lowercase().next().unwrap_or(c);
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    (0..=hay.len() - needle.len())
        .find(|&i| needle.iter().enumerate().all(|(j, &n)| fold(hay[i + j]) == n))
}

/// Le contexte gardé de part et d'autre du passage, en caractères.
const AROUND: usize = 60;

/// Le premier passage des entrées qui contient `needle`, dans ce que l'humain
/// et l'agent se sont dit — pas dans les sorties d'outils ni les réflexions.
fn snippet_in(entries: &[Value], needle: &[char]) -> Option<(String, String)> {
    for e in entries {
        let who = e.get("kind").and_then(|k| k.as_str()).unwrap_or("");
        if who != "user" && who != "agent" {
            continue;
        }
        let text: Vec<char> = e.get("text").and_then(|t| t.as_str()).unwrap_or("").chars().collect();
        let Some(at) = find_folded(&text, needle) else { continue };
        let from = at.saturating_sub(AROUND);
        let to = (at + needle.len() + AROUND).min(text.len());
        let mut snippet: String = text[from..to]
            .iter()
            .map(|&c| if c.is_whitespace() { ' ' } else { c })
            .collect();
        if from > 0 {
            snippet = format!("…{}", snippet.trim_start());
        }
        if to < text.len() {
            snippet = format!("{}…", snippet.trim_end());
        }
        return Some((snippet, who.to_string()));
    }
    None
}

/// Cherche dans le contenu des fils des deux fournisseurs. **Lu en entier,
/// ligne à ligne** ; une ligne n'est décodée que si son texte brut contient
/// déjà le mot.
pub fn search(homes: &Homes, root: &Path, query: &str, ctx: Context) -> Vec<Hit> {
    let query = query.trim();
    if query.chars().count() < 2 {
        return Vec::new();
    }
    let raw = query.to_lowercase();
    let needle: Vec<char> = query.chars().map(|c| c.to_lowercase().next().unwrap_or(c)).collect();
    let mut files: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(h) = &homes.claude {
        files.extend(claude::files(h, root).into_iter().map(|p| (CLAUDE, p)));
    }
    if let Some(h) = &homes.codex {
        files.extend(codex::files_of(h, root).into_iter().map(|(p, _)| (CODEX, p)));
    }
    files
        .into_iter()
        .filter_map(|(provider, p)| {
            use std::io::BufRead;
            let file = std::fs::File::open(&p).ok()?;
            for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
                if !line.to_lowercase().contains(&raw) {
                    continue;
                }
                let mut out = Vec::new();
                match provider {
                    CODEX => codex::entries(&[line], ctx, &mut out),
                    _ => {
                        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                        claude::to_entries(&v, ctx, &mut out);
                    }
                }
                if let Some((snippet, who)) = snippet_in(&out, &needle) {
                    let id = match provider {
                        CODEX => codex::id_of(&p)?,
                        _ => p.file_stem()?.to_string_lossy().to_string(),
                    };
                    return Some(Hit { id, provider: provider.to_string(), snippet, who });
                }
            }
            None
        })
        .collect()
}

/// Supprime une session du disque, **sur demande explicite** et jamais
/// autrement. Le dossier d'à côté (résultats d'outils, sous-agents de Claude)
/// part avec elle.
pub fn delete(homes: &Homes, root: &Path, id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("identifier refused".into());
    }
    let (_, path) = locate(homes, root, id).ok_or("session introuvable")?;
    std::fs::remove_file(&path).map_err(|e| format!("suppression impossible : {e}"))?;
    let _ = std::fs::remove_dir_all(path.with_extension(""));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relatif_a_la_racine() {
        let root = Path::new(r"C:\workspace\projets\aincubator");
        assert_eq!(relative(root, root).as_deref(), Some(""));
        assert_eq!(
            relative(root, Path::new(r"C:\workspace\projets\aincubator\research\notes")).as_deref(),
            Some("research/notes")
        );
        // Un voisin qui commence pareil n'est pas un sous-dossier.
        assert_eq!(relative(root, Path::new(r"C:\workspace\projets\aincubator2")), None);
        assert_eq!(relative(root, Path::new(r"C:\workspace")), None);
    }

    #[cfg(windows)]
    #[test]
    fn la_casse_ne_compte_pas_sous_windows() {
        let root = Path::new(r"C:\Workspace\Projets\aincubator");
        assert_eq!(
            relative(root, Path::new(r"c:\workspace\projets\aincubator\research")).as_deref(),
            Some("research")
        );
    }

    #[test]
    fn cherche_sans_la_casse() {
        let hay: Vec<char> = "Le Déploiement Vercel".chars().collect();
        let needle: Vec<char> = "déploiement".chars().collect();
        assert_eq!(find_folded(&hay, &needle), Some(3));
        let absent: Vec<char> = "absent".chars().collect();
        assert_eq!(find_folded(&hay, &absent), None);
    }

    #[test]
    fn le_contexte_envoye_a_part_ne_se_relit_pas() {
        let ctx = Context { opening: "Tu réponds depuis better-vibes," };
        assert_eq!(ctx.spoken(&["(contexte de test)\n---", "Bonjour"]), "Bonjour");
        assert_eq!(
            ctx.spoken(&["Tu réponds depuis better-vibes, situation…\n---"]),
            ""
        );
        // L'ancienne forme : collé devant, coupé au dernier séparateur.
        assert_eq!(
            ctx.spoken(&["Tu réponds depuis better-vibes, a\n---\n\nb\n---\n\nSalut"]),
            "Salut"
        );
        assert_eq!(ctx.spoken(&["Juste un message"]), "Juste un message");
    }
}
