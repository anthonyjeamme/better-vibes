//! « Laisser faire » : est-ce que l'agent demande avant d'agir, **par
//! fournisseur**.
//!
//! La réponse vit dans les réglages du projet (`.better-vibes/settings.json`),
//! une clé par fournisseur : `trust.claude`, `trust.codex`. Elle ne dépend plus
//! du fichier de Claude Code (`.claude/settings.local.json`), qui ne parlait
//! qu'à Claude : on l'importe **une fois**, la première fois qu'on lit la clé
//! de Claude, et on n'y touche plus.
//!
//! Deux valeurs : `grant` (laisser faire) et `ask` (demander). Rien d'écrit,
//! c'est que personne n'a répondu — l'écran pose alors la question.
//!
//! La règle s'applique à chaque demande d'autorisation (`acp::AppHost`), pas à
//! l'ouverture de la session : changer d'avis vaut tout de suite, sans
//! reconstruire l'agent.

use std::collections::BTreeMap;

use crate::projects::SharedStore;

pub const GRANT: &str = "grant";
pub const ASK: &str = "ask";

/// Les fournisseurs dont on garde une réponse.
pub const PROVIDERS: [&str; 2] = ["claude", "codex"];

fn key(provider: &str) -> String {
    format!("trust.{provider}")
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

/// La réponse pour ce fournisseur, `""` si personne n'a répondu.
pub fn mode(store: &SharedStore, project_id: &str, provider: &str) -> String {
    let current = crate::settings::get(store, project_id, &key(provider));
    if !current.is_empty() || provider != "claude" {
        return current;
    }
    // L'import, une fois : ce qu'on avait répondu pour Claude Code reste vrai.
    let Ok(root) = crate::projects::root_of(store, project_id) else {
        return String::new();
    };
    match imported(&crate::claude::effective(&root)) {
        Some(value) => {
            if let Err(e) = crate::settings::put(store, project_id, &key(provider), value) {
                log::warn!("[trust] import du réglage de Claude non écrit : {e}");
            }
            value.to_string()
        }
        None => String::new(),
    }
}

pub fn trusted(store: &SharedStore, project_id: &str, provider: &str) -> bool {
    mode(store, project_id, provider) == GRANT
}

/// Les réponses de tous les fournisseurs.
#[tauri::command(async)]
pub fn trust_read(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> BTreeMap<String, String> {
    PROVIDERS
        .iter()
        .map(|p| (p.to_string(), mode(&store, &project_id, p)))
        .collect()
}

/// Pose la réponse. `provider` absent : tous les fournisseurs d'un coup —
/// c'est la question posée à l'ouverture d'un projet, qui porte sur le dossier.
#[tauri::command(async)]
pub fn trust_set(
    store: tauri::State<'_, SharedStore>,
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
    for p in targets {
        crate::settings::put(&store, &project_id, &key(&p), &value)?;
    }
    Ok(trust_read(store, project_id))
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
