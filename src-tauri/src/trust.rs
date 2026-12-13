//! « Laisser faire » : est-ce que l'agent demande avant d'agir, **par
//! fournisseur** et **sur cette machine seulement**.
//!
//! Donner les pleins pouvoirs à un agent dans un dossier est une décision prise
//! par une personne pour sa machine. Écrite dans le dépôt, elle partirait avec
//! lui, et quiconque clone hériterait d'un agent qui n'attend plus personne —
//! sans que la question lui ait été posée. La réponse vit donc dans les
//! réglages de l'application (`trust.json`, dans le dossier de configuration),
//! par projet puis par fournisseur.
//!
//! Deux valeurs : `grant` (laisser faire) et `ask` (demander). Rien d'écrit,
//! c'est que personne n'a répondu — l'écran pose alors la question.
//!
//! **Deux réponses d'avant sont reprises une fois**, puis plus jamais lues :
//! - celle qu'une version précédente de cette branche rangeait dans
//!   `.better-vibes/settings.json` (`trust.claude`, `trust.codex`) — elle en est
//!   retirée au passage ;
//! - celle de Claude Code (`.claude/settings*.json`, `permissions.defaultMode`),
//!   pour Claude seulement.
//!
//! La règle s'applique à chaque demande d'autorisation (`acp::AppHost`) :
//! changer d'avis vaut tout de suite, sans reconstruire l'agent.

use std::collections::BTreeMap;
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

use crate::projects::SharedStore;

pub const GRANT: &str = "grant";
pub const ASK: &str = "ask";

/// Les fournisseurs dont on garde une réponse.
pub const PROVIDERS: [&str; 2] = ["claude", "codex"];

/// projet → fournisseur → réponse.
type Answers = BTreeMap<String, BTreeMap<String, String>>;

/// Un seul écrivain à la fois : chaque écriture relit tout le fichier.
static FILE_LOCK: Mutex<()> = Mutex::new(());

fn path(app: &AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("trust.json"))
}

fn load(app: &AppHandle) -> Answers {
    path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, answers: &Answers) -> Result<(), String> {
    let p = path(app).ok_or("dossier de configuration introuvable")?;
    let body = serde_json::to_string_pretty(answers).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("écriture impossible : {e}"))
}

/// La réponse de Claude Code, traduite, s'il en a une : `bypassPermissions`
/// voulait dire laisser faire, `default` demander. Un autre mode (plan,
/// acceptEdits…) n'est pas une réponse à notre question.
fn imported(mode: &str) -> Option<&'static str> {
    match mode {
        crate::claude::BYPASS => Some(GRANT),
        crate::claude::ASK => Some(ASK),
        _ => None,
    }
}

/// Les réponses d'avant pour ce projet, reprises puis retirées de là où elles
/// étaient. Rien à faire si le projet a déjà ses réponses ici.
fn adopt(store: &SharedStore, project_id: &str, answers: &mut Answers) -> bool {
    if answers.contains_key(project_id) {
        return false;
    }
    let mut mine = BTreeMap::new();
    let settings = crate::settings::read(store, project_id);
    for p in PROVIDERS {
        let key = format!("trust.{p}");
        if let Some(v) = settings.get(&key).filter(|v| *v == GRANT || *v == ASK) {
            mine.insert(p.to_string(), v.clone());
        }
        // Retiré du fichier versionné, qu'on ait su le lire ou non.
        if settings.contains_key(&key) {
            if let Err(e) = crate::settings::put(store, project_id, &key, "") {
                log::warn!("[trust] `{key}` non retiré de settings.json : {e}");
            }
        }
    }
    if !mine.contains_key("claude") {
        if let Ok(root) = crate::projects::root_of(store, project_id) {
            if let Some(v) = imported(&crate::claude::effective(&root)) {
                mine.insert("claude".into(), v.to_string());
            }
        }
    }
    // Un projet sans aucune réponse reste absent : la question sera posée.
    if mine.is_empty() {
        return false;
    }
    answers.insert(project_id.to_string(), mine);
    true
}

/// Toutes les réponses d'un projet (fournisseur → réponse, absentes si
/// personne n'a répondu).
fn answers_of(app: &AppHandle, project_id: &str) -> BTreeMap<String, String> {
    let _one = FILE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut all = load(app);
    let store = app.state::<SharedStore>();
    if adopt(&store, project_id, &mut all) {
        if let Err(e) = save(app, &all) {
            log::warn!("[trust] réponses reprises non écrites : {e}");
        }
    }
    all.remove(project_id).unwrap_or_default()
}

/// La réponse pour ce fournisseur, `""` si personne n'a répondu.
pub fn mode(app: &AppHandle, project_id: &str, provider: &str) -> String {
    answers_of(app, project_id).remove(provider).unwrap_or_default()
}

pub fn trusted(app: &AppHandle, project_id: &str, provider: &str) -> bool {
    mode(app, project_id, provider) == GRANT
}

/// Les réponses de tous les fournisseurs, `""` pour ceux sans réponse.
#[tauri::command(async)]
pub fn trust_read(app: AppHandle, project_id: String) -> BTreeMap<String, String> {
    let mine = answers_of(&app, &project_id);
    PROVIDERS
        .iter()
        .map(|p| (p.to_string(), mine.get(*p).cloned().unwrap_or_default()))
        .collect()
}

/// Pose la réponse. `provider` absent : tous les fournisseurs d'un coup —
/// c'est la question posée à l'ouverture d'un projet, qui porte sur le dossier.
#[tauri::command(async)]
pub fn trust_set(
    app: AppHandle,
    project_id: String,
    provider: Option<String>,
    value: String,
) -> Result<BTreeMap<String, String>, String> {
    if value != GRANT && value != ASK {
        return Err(format!("réponse inconnue : {value}"));
    }
    let targets: Vec<String> = match provider {
        Some(p) if PROVIDERS.contains(&p.as_str()) => vec![p],
        Some(p) => return Err(format!("fournisseur inconnu : {p}")),
        None => PROVIDERS.iter().map(|p| p.to_string()).collect(),
    };
    {
        // Les réponses d'avant d'abord, pour ne pas les écraser à moitié.
        let _ = answers_of(&app, &project_id);
        let _one = FILE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut all = load(&app);
        let mine = all.entry(project_id.clone()).or_default();
        for p in targets {
            mine.insert(p, value.clone());
        }
        save(&app, &all)?;
    }
    Ok(trust_read(app, project_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seuls_les_deux_modes_de_claude_valent_reponse() {
        assert_eq!(imported("bypassPermissions"), Some(GRANT));
        assert_eq!(imported("default"), Some(ASK));
        assert_eq!(imported("plan"), None);
        assert_eq!(imported(""), None);
    }
}
