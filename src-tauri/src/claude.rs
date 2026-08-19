//! Ce que Claude Code lit dans le dossier du projet.
//!
//! **Ce n'est pas notre fichier.** `.claude/settings.json` appartient à l'agent
//! et à la personne qui l'a écrit ; nous n'y touchons que sur une réponse
//! explicite, et jamais pour autre chose que la clé qu'on nous a demandé de
//! poser. Le reste du fichier ressort tel qu'il est entré.
//!
//! Le seul réglage qu'on manipule ici est `permissions.defaultMode` : c'est lui
//! qui décide si l'agent demande la permission avant d'agir, et c'est la
//! question qu'on pose à l'ouverture d'un projet (voir `Trust` côté interface).
//! Le reste de la configuration de Claude Code se règle chez Claude Code.

use crate::held::held;
use crate::projects::SharedStore;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

const DIR: &str = ".claude";

/// Les deux fichiers du projet, **dans l'ordre où Claude Code les empile** :
/// le second passe par-dessus le premier (`settings.js` de l'adaptateur ACP).
/// L'ordre compte deux fois ici — pour savoir ce qui s'applique vraiment, et
/// pour savoir où écrire.
const FILES: [&str; 2] = ["settings.json", "settings.local.json"];

/// L'agent agit sans demander.
pub const BYPASS: &str = "bypassPermissions";
/// L'agent demande, et c'est l'humain qui tranche à chaque fois.
pub const ASK: &str = "default";

/// Le mode déclaré par un fichier, s'il en déclare un.
///
/// `None` recouvre trois cas qu'on n'a aucune raison de distinguer : pas de
/// fichier, pas de bloc `permissions`, pas de `defaultMode`. Dans les trois,
/// personne n'a répondu à la question.
///
/// **Un fichier illisible rend `None` aussi**, et c'est volontaire côté
/// lecture : on ne va pas refuser d'afficher l'atelier parce qu'une virgule
/// traîne. L'écriture, elle, ne se le permet pas — voir `with_mode`.
fn mode_in(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let mode = value.get("permissions")?.get("defaultMode")?.as_str()?;
    Some(mode.to_string())
}

fn mode_of(file: &Path) -> Option<String> {
    mode_in(&std::fs::read_to_string(file).ok()?)
}

/// Le fichier, avec le mode posé dedans — **et rien d'autre de changé**.
///
/// On repasse par `Value` plutôt que par une structure à nous : une structure
/// ne connaît que les clés qu'on lui a apprises, et tout ce qu'elle ignore
/// disparaît à la réécriture. Le fichier de quelqu'un peut porter des règles
/// d'autorisation, des variables d'environnement, des crochets — on n'a pas à
/// les comprendre pour les rendre intacts.
///
/// **Illisible, on refuse.** Un JSON cassé qu'on remplacerait par un fichier
/// tout neuf, c'est la configuration de quelqu'un effacée par un clic qui
/// promettait une case à cocher. L'erreur remonte à l'écran, et le fichier
/// reste comme il est.
///
/// Ce qu'on ne préserve pas : l'ordre des clés. `serde_json` range un objet par
/// ordre alphabétique, et le tri ne perd rien — mais le diff, lui, montrera
/// plus que la ligne qu'on a ajoutée.
fn with_mode(raw: &str, mode: &str) -> Result<String, String> {
    let mut root: Value = if raw.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(raw)
            .map_err(|e| format!("{DIR}/… est illisible ({e}) : on n'y touche pas"))?
    };

    let Value::Object(map) = &mut root else {
        return Err(format!("{DIR}/… ne contient pas un objet : on n'y touche pas"));
    };
    let perms = map
        .entry("permissions")
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(perms) = perms else {
        return Err(format!(
            "{DIR}/… : `permissions` n'est pas un objet, on n'y touche pas"
        ));
    };
    perms.insert("defaultMode".into(), Value::String(mode.to_string()));

    let mut out = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    out.push('\n');
    Ok(out)
}

fn root_of(store: &SharedStore, id: &str) -> Result<PathBuf, String> {
    held(&store)
        .get(id)
        .map(|p| p.path)
        .ok_or_else(|| format!("projet inconnu : {id}"))
}

/// Le mode qui s'applique pour de bon, et le fichier qui le dit.
///
/// Les deux fichiers du projet peuvent parler ; c'est le dernier qui gagne. On
/// rend un mode vide quand aucun ne se prononce : c'est le signal que la
/// question n'a jamais été posée à quelqu'un.
///
/// Le réglage de la machine (`~/.claude/settings.json`) n'est pas regardé : il
/// vaut pour tous les projets, et cette question-ci porte sur celui-ci.
fn effective(root: &Path) -> (String, PathBuf) {
    let dir = root.join(DIR);
    for name in FILES.iter().rev() {
        let file = dir.join(name);
        if let Some(mode) = mode_of(&file) {
            return (mode, file);
        }
    }
    (String::new(), dir.join(FILES[0]))
}

// ------------------------------------------------------------------- commands

/// Ce que l'agent a le droit de faire ici, sans demander.
///
/// Chaîne vide = personne n'a répondu. L'interface s'en sert pour savoir s'il
/// faut poser la question, et pour montrer la réponse dans les réglages.
#[tauri::command]
pub fn claude_mode(store: tauri::State<'_, SharedStore>, project_id: String) -> Result<String, String> {
    Ok(effective(&root_of(&store, &project_id)?).0)
}

/// Pose le mode, **là où il sera lu**.
///
/// Si un `settings.local.json` tranche déjà, c'est lui qu'on modifie : écrire
/// dans `settings.json` pendant qu'un autre fichier le recouvre, c'est un
/// réglage qui ne fait rien et une personne qui cherche pourquoi. Sinon on
/// écrit `settings.json`, le fichier qui part avec le dépôt.
#[tauri::command]
pub fn claude_set_mode(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    mode: String,
) -> Result<String, String> {
    if mode != BYPASS && mode != ASK {
        return Err(format!("mode inconnu : {mode}"));
    }
    // `effective` désigne déjà le bon fichier dans les trois cas : celui qui se
    // prononce, ou `settings.json` quand aucun ne le fait.
    let (_, file) = effective(&root_of(&store, &project_id)?);

    let raw = std::fs::read_to_string(&file).unwrap_or_default();
    let body = with_mode(&raw, &mode)?;
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("création de {DIR} impossible : {e}"))?;
    }
    crate::fsx::write_atomic(&file, body).map_err(|e| format!("écriture impossible : {e}"))?;
    Ok(mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn un_fichier_absent_devient_le_fichier_minimal() {
        let out = with_mode("", BYPASS).expect("écriture");
        assert_eq!(mode_in(&out).as_deref(), Some(BYPASS));
        // Rien d'autre que ce qu'on a promis : le fichier tient en une clé.
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 1);
        assert!(out.ends_with('\n'), "{out}");
    }

    /// Le cas qui compte : quelqu'un a déjà réglé des choses ici, et il les
    /// retrouve. Y compris à l'intérieur de `permissions`, où l'on écrit.
    #[test]
    fn ce_qui_etait_ecrit_reste_ecrit() {
        let before = r#"{
          "env": { "FOO": "bar" },
          "permissions": { "allow": ["Bash(npm test:*)"], "deny": [] }
        }"#;
        let out = with_mode(before, ASK).expect("écriture");
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["env"]["FOO"], "bar");
        assert_eq!(v["permissions"]["allow"][0], "Bash(npm test:*)");
        assert!(v["permissions"]["deny"].is_array());
        assert_eq!(mode_in(&out).as_deref(), Some(ASK));
    }

    /// On remplace une réponse par l'autre, sans empiler.
    #[test]
    fn repondre_deux_fois_ne_laisse_qu_une_reponse() {
        let once = with_mode("", BYPASS).unwrap();
        let twice = with_mode(&once, ASK).unwrap();
        assert_eq!(mode_in(&twice).as_deref(), Some(ASK));
        assert_eq!(twice.matches("defaultMode").count(), 1, "{twice}");
    }

    /// Un fichier qu'on ne sait pas lire n'est pas un fichier qu'on peut
    /// remplacer. C'est la configuration de quelqu'un.
    #[test]
    fn un_fichier_casse_est_refuse_pas_ecrase() {
        assert!(with_mode("{ pas du json", BYPASS).is_err());
        assert!(with_mode("[1, 2]", BYPASS).is_err());
        assert!(with_mode(r#"{ "permissions": 3 }"#, BYPASS).is_err());
    }

    #[test]
    fn sans_reponse_on_ne_lit_rien() {
        assert_eq!(mode_in("{}"), None);
        assert_eq!(mode_in(r#"{ "permissions": {} }"#), None);
        assert_eq!(mode_in("{ cassé"), None);
    }
}
