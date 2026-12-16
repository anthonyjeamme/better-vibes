//! Ce que Claude Code lit dans le dossier du projet — **en lecture seule**.
//!
//! On n'écrit plus dans `.claude/settings*.json` : la réponse à « est-ce que
//! l'agent demande ? » vit maintenant dans les réglages du projet, un par
//! fournisseur (voir `trust.rs`). Ce module ne sert plus qu'à **importer** une
//! fois ce que Claude Code y avait écrit, pour ne pas reposer une question à
//! laquelle quelqu'un a déjà répondu.

use serde_json::Value;
use std::path::Path;

const DIR: &str = ".claude";

/// Les deux fichiers du projet, **dans l'ordre où Claude Code les empile** :
/// le second passe par-dessus le premier.
const FILES: [&str; 2] = ["settings.json", "settings.local.json"];

/// L'agent agit sans demander.
pub const BYPASS: &str = "bypassPermissions";
/// L'agent demande, et c'est l'humain qui tranche à chaque fois.
pub const ASK: &str = "default";

/// Le mode déclaré par un fichier, s'il en déclare un. Un fichier illisible
/// ne déclare rien.
fn mode_in(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let mode = value.get("permissions")?.get("defaultMode")?.as_str()?;
    Some(mode.to_string())
}

fn mode_of(file: &Path) -> Option<String> {
    mode_in(&std::fs::read_to_string(file).ok()?)
}

/// Le mode qui s'applique chez Claude Code, vide quand aucun fichier ne se
/// prononce. Le réglage de la machine (`~/.claude/settings.json`) n'est pas
/// regardé : il vaut pour tous les projets, la question porte sur celui-ci.
pub fn effective(root: &Path) -> String {
    let dir = root.join(DIR);
    FILES
        .iter()
        .rev()
        .find_map(|name| mode_of(&dir.join(name)))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sans_reponse_on_ne_lit_rien() {
        assert_eq!(mode_in("{}"), None);
        assert_eq!(mode_in(r#"{ "permissions": {} }"#), None);
        assert_eq!(mode_in("{ cassé"), None);
        assert_eq!(
            mode_in(r#"{ "permissions": { "defaultMode": "bypassPermissions" } }"#).as_deref(),
            Some(BYPASS)
        );
    }

    /// Le fichier local passe par-dessus le versionné, comme chez Claude Code.
    #[test]
    fn le_local_tranche() {
        let root = std::env::temp_dir().join(format!("bv-claude-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(DIR)).unwrap();
        let body = |m: &str| format!(r#"{{ "permissions": {{ "defaultMode": "{m}" }} }}"#);
        std::fs::write(root.join(DIR).join("settings.json"), body(BYPASS)).unwrap();
        assert_eq!(effective(&root), BYPASS);
        std::fs::write(root.join(DIR).join("settings.local.json"), body(ASK)).unwrap();
        assert_eq!(effective(&root), ASK);
    }
}
