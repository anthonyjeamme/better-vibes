//! Git : ce qui rend une clôture consultable.
//!
//! Une tâche « terminée » n'est qu'un mot dans un fichier. Un commit est un
//! **artefact inspectable** — on peut le rouvrir, le lire, le défaire.
//!
//! Trois règles tenues ici :
//!   - c'est l'application qui commite, jamais l'agent ;
//!   - au moment de la validation humaine, jamais à la fin d'un tour ;
//!   - on ne commite que ce qui a été **montré**.
//!
//! Et une réalité qu'on ne peut pas supposer : **un projet contient N dépôts**.
//! Un dossier de travail peut n'être pas versionné et contenir trente dépôts,
//! parfois imbriqués. Le dépôt propriétaire d'un fichier est donc *le plus
//! profond qui le contient*, et tout ici raisonne par dépôt.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

/// Profondeur de recherche des dépôts. Au-delà, on considère qu'on est dans des
/// données, pas dans du code.
const MAX_DEPTH: usize = 4;

const SKIP: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".git",
    ".cache",
    "vendor",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// Code court de `git status --porcelain` : `M`, `A`, `??`, `D`…
    pub status: String,
    /// Chemin relatif **au dépôt**.
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    /// Chemin relatif à la racine du projet. Vide = la racine elle-même.
    pub path: String,
    pub name: String,
    pub branch: String,
    /// Commits en avance sur la branche distante. `null` si aucun suivi.
    pub ahead: Option<u32>,
    pub changes: Vec<Change>,
}

fn root(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))
}

/// Le dossier d'un dépôt du projet. `repo` vide désigne la racine.
fn cwd_of(store: &SharedStore, project_id: &str, repo: &str) -> Result<PathBuf, String> {
    let root = root(store, project_id)?;
    Ok(if repo.is_empty() {
        root
    } else {
        root.join(repo)
    })
}

fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let out = cmd.output().map_err(|e| format!("git introuvable : {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Trouve tous les dépôts, y compris imbriqués : un dépôt à l'intérieur d'un
/// autre est un dépôt à part entière, et c'est lui qui possède ses fichiers.
fn discover(root: &Path, dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if dir.join(".git").exists() {
        out.push(dir.to_path_buf());
    }
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.filter_map(Result::ok) {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if SKIP.contains(&name.as_str()) || name.starts_with('.') {
            continue;
        }
        discover(root, &p, depth + 1, out);
    }
}

fn parse_changes(raw: &str) -> Vec<Change> {
    raw.lines()
        .filter(|l| l.len() > 3)
        .map(|l| {
            let (code, path) = l.split_at(2);
            Change {
                status: code.trim().to_string(),
                // Les renommages s'écrivent « ancien -> nouveau » : on garde la cible.
                path: path
                    .trim()
                    .rsplit(" -> ")
                    .next()
                    .unwrap_or("")
                    .trim_matches('"')
                    .to_string(),
            }
        })
        .filter(|c| !c.path.is_empty())
        .collect()
}

/// Dernier état connu par projet, pour peindre le panneau tout de suite.
///
/// Ce n'est pas de la mémoire : c'est le résultat d'une dérivation, gardé le
/// temps d'en refaire une. Il s'affiche donc, mais il est remplacé dès que le
/// vrai état arrive — jamais gardé faute de mieux.
fn repos_cache() -> &'static Mutex<HashMap<String, Vec<Repo>>> {
    static C: OnceLock<Mutex<HashMap<String, Vec<Repo>>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

/// Le dernier état connu, immédiatement. Vide si on n'a jamais regardé.
#[tauri::command]
pub fn git_repos_cached(project_id: String) -> Vec<Repo> {
    repos_cache()
        .lock()
        .unwrap()
        .get(&project_id)
        .cloned()
        .unwrap_or_default()
}

fn scan_repos(root: &Path) -> Vec<Repo> {
    let mut dirs = Vec::new();
    discover(root, root, 0, &mut dirs);

    // Le plus profond d'abord : c'est l'ordre qui sert à attribuer un fichier.
    dirs.sort_by_key(|d| std::cmp::Reverse(d.components().count()));

    dirs.into_iter()
        .filter_map(|dir| {
            let rel = dir
                .strip_prefix(root)
                .ok()?
                .to_string_lossy()
                .replace('\\', "/");
            let branch = git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])
                .unwrap_or_default()
                .trim()
                .to_string();
            let changes = parse_changes(
                &git(&dir, &["status", "--porcelain=v1", "--untracked-files=all"]).ok()?,
            );
            let ahead = git(&dir, &["rev-list", "--count", "@{upstream}..HEAD"])
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok());

            Some(Repo {
                name: if rel.is_empty() {
                    root.file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| "racine".into())
                } else {
                    rel.clone()
                },
                path: rel,
                branch,
                ahead,
                changes,
            })
        })
        .collect()
}

/// État de tous les dépôts du projet. Les dépôts sans rien à signaler sont
/// conservés — c'est ce qui permet d'afficher « rien à commiter » honnêtement.
///
/// **`async` obligatoire.** Une commande Tauri synchrone s'exécute sur le fil
/// principal : sur un projet à trente dépôts, ce parcours plus trois
/// sous-processus par dépôt gelait tout le reste — services, notes, rendu.
#[tauri::command]
pub async fn git_repos(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Repo>, String> {
    let root = root(&store, &project_id)?;
    let repos = tauri::async_runtime::spawn_blocking(move || scan_repos(&root))
        .await
        .map_err(|e| format!("reading the repositories was interrupted: {e}"))?;

    repos_cache()
        .lock()
        .unwrap()
        .insert(project_id, repos.clone());
    Ok(repos)
}

/// Commite dans **un** dépôt. Les chemins sont relatifs à ce dépôt.
#[tauri::command]
pub async fn git_commit(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    message: String,
    paths: Vec<String>,
) -> Result<String, String> {
    if paths.is_empty() {
        return Err("nothing to commit".into());
    }
    let cwd = cwd_of(&store, &project_id, &repo)?;

    tauri::async_runtime::spawn_blocking(move || {
        let mut add: Vec<&str> = vec!["add", "--"];
        add.extend(paths.iter().map(String::as_str));
        git(&cwd, &add)?;

        // `--only` : on ne commite que ce qu'on vient d'ajouter, même si l'index
        // contenait déjà autre chose.
        let mut commit: Vec<&str> = vec!["commit", "--only", "-m", &message, "--"];
        commit.extend(paths.iter().map(String::as_str));
        git(&cwd, &commit)?;

        Ok(git(&cwd, &["rev-parse", "--short", "HEAD"])?
            .trim()
            .to_string())
    })
    .await
    .map_err(|e| format!("commit interrompu : {e}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub date: String,
    pub author: String,
    pub subject: String,
}

/// L'historique d'un dépôt. C'est ce qui rend une clôture réellement
/// consultable : un hash ne sert à rien si on ne peut pas le rouvrir.
#[tauri::command]
pub async fn git_log(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    limit: Option<u32>,
) -> Result<Vec<Commit>, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    let n = format!("-{}", limit.unwrap_or(40));

    tauri::async_runtime::spawn_blocking(move || {
        // Un séparateur improbable vaut mieux qu'un format à parser finement.
        let raw = git(
            &cwd,
            &["log", &n, "--date=short", "--format=%h\u{1f}%ad\u{1f}%an\u{1f}%s"],
        )?;

        Ok(raw
            .lines()
            .filter_map(|l| {
                let mut p = l.split('\u{1f}');
                Some(Commit {
                    hash: p.next()?.to_string(),
                    date: p.next()?.to_string(),
                    author: p.next()?.to_string(),
                    subject: p.next().unwrap_or("").to_string(),
                })
            })
            .collect())
    })
    .await
    .map_err(|e| format!("lecture de l'historique interrompue : {e}"))?
}

/// Le contenu d'un commit : résumé des fichiers puis le diff.
/// Tronqué — un diff énorme n'aide personne à l'écran, et surtout pas un agent.
#[tauri::command]
pub async fn git_show(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
    hash: String,
) -> Result<String, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;

    tauri::async_runtime::spawn_blocking(move || {
        let stat = git(
            &cwd,
            &["show", "--stat", "--format=%s%n%n%an · %ad%n", "--date=short", &hash],
        )?;
        let patch = git(&cwd, &["show", "--format=", "--unified=3", &hash])?;

        const MAX: usize = 24_000;
        let patch = if patch.len() > MAX {
            format!(
                "{}\n\n[…diff tronqué, {} caractères de plus]",
                &patch[..MAX],
                patch.len() - MAX
            )
        } else {
            patch
        };

        Ok(format!("{stat}\n{patch}"))
    })
    .await
    .map_err(|e| format!("lecture du commit interrompue : {e}"))?
}

/// L'ampleur de ce qui part. **Comptée ici, jamais écrite par le modèle** — un
/// résumé qui annonçait « cent commits » pour soixante-quatorze a suffi à
/// trancher : un nombre ne sort pas d'un agent.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub commits: usize,
    pub files: usize,
    pub insertions: usize,
    pub deletions: usize,
}

/// Un sujet de la publication, et les commits qui lui appartiennent. Le compte
/// se déduit de `hashes` : le modèle groupe, il ne compte pas.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chantier {
    pub label: String,
    pub detail: String,
    pub hashes: Vec<String>,
}

/// Ce que rend l'agent, avant validation. Tous les champs sont optionnels :
/// une réponse partielle vaut mieux qu'un écran vide.
#[derive(Debug, Default, Deserialize)]
struct Draft {
    #[serde(default)]
    headline: String,
    #[serde(default)]
    chantiers: Vec<DraftChantier>,
}

#[derive(Debug, Deserialize)]
struct DraftChantier {
    #[serde(default)]
    label: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    hashes: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub added: usize,
    pub deleted: usize,
    pub binary: bool,
    /// Combien de commits ont touché ce fichier. C'est la relation lue à
    /// l'envers — et le seul chiffre qui dit où le travail s'est *repris*.
    pub commits: usize,
}

/// Les faits. Gratuits, instantanés, toujours vrais.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub commits: Vec<Commit>,
    pub files: Vec<FileChange>,
    pub tally: Tally,
    /// hash → chemins touchés.
    ///
    /// C'est **une relation, pas un affichage** : elle répond aussi bien à
    /// « quels fichiers pour ce commit » qu'à « quels commits pour ce fichier »
    /// ou « pour ce chantier ». Les trois questions sont la même lue dans trois
    /// sens, donc on la calcule une fois.
    pub touches: HashMap<String, Vec<String>>,
}

/// Ce que l'agent en dit. Générée, donc séparée : elle arrive après, elle peut
/// manquer, et l'écran doit rester utilisable sans elle.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub headline: String,
    pub chantiers: Vec<Chantier>,
    /// Non vide si l'analyse n'a pas abouti. On le dit, on ne fait pas semblant.
    pub error: String,
}

/// Même ensemble de commits, même regroupement : on ne le refait pas.
///
/// **La clé est le contenu** — dépôt plus liste exacte des hashs en attente —
/// donc il n'y a aucune invalidation à écrire. Un commit de plus, un push
/// effectué, et la clé change d'elle-même. Une entrée ne peut pas mentir.
fn analysis_cache() -> &'static Mutex<HashMap<String, Analysis>> {
    static C: OnceLock<Mutex<HashMap<String, Analysis>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

const PUSH_PROMPT: &str = r#"Voici ce qui est sur le point d'être publié sur le dépôt distant.

Réponds UNIQUEMENT par un objet JSON, sans texte autour et sans balises de code, de cette forme :

{
  "headline": "une seule phrase en français, 12 mots maximum, ce qu'on dirait à voix haute",
  "chantiers": [
    { "label": "deux ou trois mots", "detail": "quelques mots en minuscules, jamais une phrase", "hashes": ["a1b2c3d"] }
  ]
}

Règles :
- chaque commit appartient à exactement un chantier ; n'invente aucun hash et n'en oublie aucun ;
- trois à six chantiers, du plus gros au plus petit ; regroupe par sujet traité, jamais par type de commit ;
- n'écris aucun nombre nulle part : ni commits, ni fichiers, ni lignes. Ils sont comptés ailleurs.

N'invente rien."#;

/// `--numstat` : `ajouts<TAB>retraits<TAB>chemin`, `-` pour le binaire.
/// On lit le format machine plutôt que `--stat`, qui est un format d'affichage
/// — aligné à la main, tronqué, et traduit selon la langue de git.
fn parse_numstat(raw: &str) -> Vec<FileChange> {
    raw.lines()
        .filter_map(|line| {
            let mut p = line.split('\t');
            let add = p.next()?;
            let del = p.next()?;
            let path = p.next()?.trim();
            (!path.is_empty()).then(|| FileChange {
                path: path.trim_matches('"').to_string(),
                added: add.parse().unwrap_or(0),
                deleted: del.parse().unwrap_or(0),
                binary: add == "-",
                // Renseigné juste après, depuis la relation.
                commits: 0,
            })
        })
        .collect()
}

/// `git log --numstat` avec un séparateur devant chaque commit : la relation
/// entière en une seule commande, plutôt qu'un `git show` par commit.
fn parse_touches(raw: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    let mut current: Option<String> = None;

    for line in raw.lines() {
        if let Some(hash) = line.strip_prefix('\u{1e}') {
            let hash = hash.trim().to_string();
            out.entry(hash.clone()).or_default();
            current = Some(hash);
            continue;
        }
        let Some(h) = current.as_ref() else { continue };
        let mut p = line.split('\t');
        // On saute les deux compteurs : seul le chemin nous intéresse ici.
        let (Some(_), Some(_), Some(path)) = (p.next(), p.next(), p.next()) else {
            continue;
        };
        let path = path.trim().trim_matches('"');
        if !path.is_empty() {
            out.entry(h.clone()).or_default().push(path.to_string());
        }
    }
    out
}

fn tally(files: &[FileChange], commits: usize) -> Tally {
    Tally {
        commits,
        files: files.len(),
        insertions: files.iter().map(|f| f.added).sum(),
        deletions: files.iter().map(|f| f.deleted).sum(),
    }
}

/// Les commits en avance sur la branche distante.
fn ahead_commits(cwd: &Path) -> Vec<Commit> {
    git(
        cwd,
        &[
            "log",
            "@{upstream}..HEAD",
            "--date=short",
            "--format=%h\u{1f}%ad\u{1f}%an\u{1f}%s",
        ],
    )
    .unwrap_or_default()
    .lines()
    .filter_map(|l| {
        let mut p = l.split('\u{1f}');
        Some(Commit {
            hash: p.next()?.to_string(),
            date: p.next()?.to_string(),
            author: p.next()?.to_string(),
            subject: p.next().unwrap_or("").to_string(),
        })
    })
    .collect()
}

/// Un modèle encadre parfois sa réponse malgré la consigne. On prend le plus
/// grand objet plausible plutôt que d'échouer sur une accolade en trop.
fn extract_json(raw: &str) -> Option<&str> {
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    (end > start).then(|| &raw[start..=end])
}

/// Ce qui partira au prochain push. **Instantané** : que du git.
///
/// Esprit tour de contrôle : rien ne décolle sans qu'on ait vu ce que c'est. Et
/// ce qu'on voit d'abord ne dépend d'aucun modèle — l'écran est complet et
/// décidable même si l'analyse ne revient jamais.
#[tauri::command]
pub async fn git_pending(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<Pending, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || pending_of(&cwd))
        .await
        .map_err(|e| format!("lecture de ce qui va partir interrompue : {e}"))?
}

fn pending_of(cwd: &Path) -> Result<Pending, String> {
    let commits = ahead_commits(cwd);
    if commits.is_empty() {
        return Ok(Pending {
            commits,
            files: Vec::new(),
            tally: Tally::default(),
            touches: HashMap::new(),
        });
    }

    // `--no-renames` dans les deux commandes : sans ça, git écrit parfois un
    // renommage `a/{b => c}/d` et les chemins ne se recoupent plus d'une
    // commande à l'autre — la relation ne joindrait plus rien. Un renommage
    // apparaît donc en suppression plus ajout, ce qui est vrai et joignable.
    let mut files = parse_numstat(
        &git(
            &cwd,
            &["diff", "--numstat", "--no-renames", "@{upstream}..HEAD"],
        )
        .unwrap_or_default(),
    );
    let touches = parse_touches(
        &git(
            &cwd,
            &[
                "log",
                "@{upstream}..HEAD",
                "--numstat",
                "--no-renames",
                "--format=\u{1e}%h",
            ],
        )
        .unwrap_or_default(),
    );
    // La relation lue à l'envers : combien de commits par fichier.
    let mut per_file: HashMap<&str, usize> = HashMap::new();
    for paths in touches.values() {
        for p in paths {
            *per_file.entry(p.as_str()).or_default() += 1;
        }
    }
    for f in &mut files {
        f.commits = per_file.get(f.path.as_str()).copied().unwrap_or(0);
    }

    // Le plus gros d'abord : la tête de liste dit où est la masse. L'ordre
    // alphabétique mettrait `.claude/` et `CLAUDE.md` en haut, c'est-à-dire le
    // bruit avant le travail.
    files.sort_by_key(|f| std::cmp::Reverse(f.added + f.deleted));

    let tally = tally(&files, commits.len());
    Ok(Pending {
        commits,
        files,
        tally,
        touches,
    })
}

/// Ce que l'agent dit de la publication. **Séparée du reste et lente** : elle
/// arrive après, la modale ne l'attend pas.
///
/// L'agent ne rend pas de prose mais des **champs** — un groupement par sujet et
/// des points d'attention. Il n'a autorité sur rien : les nombres viennent de
/// git, les hashs sont revalidés contre la liste réelle, et son groupement n'est
/// qu'un index de commits qu'on peut déplier.
#[tauri::command]
pub async fn git_pending_analysis(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<Analysis, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    let cwd_str = cwd.to_string_lossy().to_string();

    let commits = ahead_commits(&cwd);
    if commits.is_empty() {
        return Ok(Analysis::default());
    }

    let key = format!(
        "{}|{}",
        cwd.display(),
        commits
            .iter()
            .map(|c| c.hash.as_str())
            .collect::<Vec<_>>()
            .join(",")
    );
    if let Some(hit) = analysis_cache().lock().unwrap().get(&key) {
        return Ok(hit.clone());
    }

    let subjects = commits
        .iter()
        .map(|c| format!("- {} {}", c.hash, c.subject))
        .collect::<Vec<_>>()
        .join("\n");
    let stat = git(&cwd, &["diff", "--stat", "@{upstream}..HEAD"]).unwrap_or_default();
    let prompt = format!(
        "{PUSH_PROMPT}\n\nCommits :\n{subjects}\n\nFichiers touchés :\n{}",
        stat.chars().take(6000).collect::<String>()
    );

    // Regrouper soixante-dix commits par sujet demande plus que résumer : Haiku
    // laissait passer des pans entiers. Le délai peut être large maintenant que
    // plus personne ne l'attend pour décider.
    let handle = app.clone();
    let raw_draft = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd_str,
            "commits",
            &prompt,
            Some("sonnet"),
            std::time::Duration::from_secs(180),
        )
    })
    .await
    .map_err(|e| format!("analyse interrompue : {e}"))?;

    let raw_draft = match raw_draft {
        Ok(s) => s,
        Err(e) => {
            return Ok(Analysis {
                error: e,
                ..Default::default()
            })
        }
    };

    let Some(draft) = extract_json(&raw_draft).and_then(|j| serde_json::from_str::<Draft>(j).ok())
    else {
        // On le dit au lieu de dégrader en silence : un écran qui montre un seul
        // groupe « Contenu » ressemble à un résultat, alors que c'est une panne.
        return Ok(Analysis {
            error: format!(
                "unreadable answer ({} characters)",
                raw_draft.trim().chars().count()
            ),
            ..Default::default()
        });
    };

    // Le regroupement ne doit ni inventer ni perdre : un hash inconnu est
    // écarté, un commit non réclamé retombe dans un dernier groupe. La somme
    // des chantiers vaut donc toujours le nombre de commits affiché en tête.
    let known: Vec<&str> = commits.iter().map(|c| c.hash.as_str()).collect();
    let mut seen: Vec<String> = Vec::new();
    let mut chantiers: Vec<Chantier> = Vec::new();

    for c in draft.chantiers {
        let mut hashes = Vec::new();
        for h in c.hashes {
            if known.contains(&h.as_str()) && !seen.contains(&h) {
                seen.push(h.clone());
                hashes.push(h);
            }
        }
        if hashes.is_empty() || c.label.trim().is_empty() {
            continue;
        }
        chantiers.push(Chantier {
            label: c.label.trim().to_string(),
            detail: c.detail.trim().to_string(),
            hashes,
        });
    }

    let rest: Vec<String> = commits
        .iter()
        .map(|c| c.hash.clone())
        .filter(|h| !seen.contains(h))
        .collect();
    if !rest.is_empty() {
        chantiers.push(Chantier {
            label: if chantiers.is_empty() { "Contenu" } else { "Autres" }.into(),
            detail: String::new(),
            hashes: rest,
        });
    }

    let analysis = Analysis {
        headline: draft.headline.trim().to_string(),
        chantiers,
        error: String::new(),
    };

    // Seuls les succès sont mémorisés : un échec doit rester réessayable.
    {
        let mut c = analysis_cache().lock().unwrap();
        // Garde-fou grossier — on garde quelques publications, pas un journal.
        if c.len() > 32 {
            c.clear();
        }
        c.insert(key, analysis.clone());
    }

    Ok(analysis)
}

/// Pousse un dépôt. Geste explicite et séparé : un commit est rattrapable,
/// une publication ne l'est pas.
#[tauri::command]
pub async fn git_push(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    repo: String,
) -> Result<String, String> {
    let cwd = cwd_of(&store, &project_id, &repo)?;
    tauri::async_runtime::spawn_blocking(move || {
        git(&cwd, &["push"]).map(|s| s.trim().to_string())
    })
    .await
    .map_err(|e| format!("push interrompu : {e}"))?
}
