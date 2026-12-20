//! Un seul sélecteur de modèle pour tous les fournisseurs.
//!
//! La session en cours annonce ses propres modèles ; on y ajoute ceux des
//! autres fournisseurs, marqués de leur nom (`codex:gpt-6.3-astra`). Choisir
//! l'un de ceux-là, c'est changer de fournisseur — ce que l'application fait
//! en rouvrant la conversation, pas la session.

use crate::event::{ConfigChoice, ConfigOption};

/// Un fournisseur tel qu'on le montre dans le sélecteur.
#[derive(Debug, Clone)]
pub struct Offer {
    pub provider: &'static str,
    pub label: &'static str,
    pub models: Vec<ConfigChoice>,
}

/// La valeur d'un modèle d'un autre fournisseur.
pub fn foreign(provider: &str, model: &str) -> String {
    format!("{provider}:{model}")
}

/// `codex:gpt-6.3-astra` → `("codex", "gpt-6.3-astra")`, si `codex` est un
/// des fournisseurs connus. Une valeur sans préfixe connu appartient à la
/// session en cours.
pub fn parse<'a>(value: &'a str, known: &[&str]) -> Option<(&'a str, &'a str)> {
    let (p, m) = value.split_once(':')?;
    known.contains(&p).then_some((p, m))
}

/// La valeur telle que la session en cours la connaît : `claude:default` sur
/// une session Claude devient `default`. Un préfixe d'un autre fournisseur,
/// ou aucun préfixe, la laisse telle quelle.
pub fn own<'a>(value: &'a str, current: &str, known: &[&str]) -> &'a str {
    match parse(value, known) {
        Some((p, m)) if p == current => m,
        _ => value,
    }
}

/// Les réglages de la session, avec les modèles des autres fournisseurs
/// ajoutés au sélecteur `model`.
pub fn merge(current: &Offer, options: Vec<ConfigOption>, others: &[Offer]) -> Vec<ConfigOption> {
    let extra: Vec<ConfigChoice> = others
        .iter()
        .filter(|o| o.provider != current.provider)
        .flat_map(|o| {
            o.models.iter().map(move |m| ConfigChoice {
                value: foreign(o.provider, &m.value),
                name: format!("{} · {}", o.label, m.name),
                description: m.description.clone(),
            })
        })
        .collect();
    if extra.is_empty() {
        return options;
    }
    let mut options = options;
    match options.iter_mut().find(|o| o.id == "model") {
        Some(model) => {
            for c in &mut model.options {
                c.name = format!("{} · {}", current.label, c.name);
            }
            model.options.extend(extra);
        }
        None => options.insert(
            0,
            ConfigOption {
                id: "model".into(),
                name: "Model".into(),
                current_value: None,
                options: extra,
            },
        ),
    }
    options
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(v: &str) -> ConfigChoice {
        ConfigChoice { value: v.into(), name: v.to_uppercase(), description: None }
    }

    #[test]
    fn codex_rejoint_le_selecteur_de_claude() {
        let claude = Offer { provider: "claude", label: "Claude", models: vec![] };
        let codex = Offer { provider: "codex", label: "Codex", models: vec![choice("gpt-6.3-astra")] };
        let options = vec![ConfigOption {
            id: "model".into(),
            name: "Model".into(),
            current_value: Some("opus".into()),
            options: vec![choice("opus")],
        }];
        let merged = merge(&claude, options, &[claude.clone(), codex]);
        let values: Vec<&str> = merged[0].options.iter().map(|c| c.value.as_str()).collect();
        assert_eq!(values, vec!["opus", "codex:gpt-6.3-astra"]);
        assert_eq!(merged[0].options[1].name, "Codex · GPT-6.3-ASTRA");
        assert_eq!(merged[0].current_value.as_deref(), Some("opus"));
    }

    #[test]
    fn une_valeur_sans_prefixe_connu_reste_a_la_session() {
        let known = ["claude", "codex"];
        assert_eq!(parse("codex:gpt-6", &known), Some(("codex", "gpt-6")));
        assert_eq!(parse("opus", &known), None);
        assert_eq!(parse("us.anthropic:x", &known), None);
    }

    #[test]
    fn le_prefixe_du_fournisseur_en_place_est_retire() {
        let known = ["claude", "codex"];
        assert_eq!(own("claude:default", "claude", &known), "default");
        assert_eq!(own("codex:gpt-6.3-astra", "codex", &known), "gpt-6.3-astra");
        assert_eq!(own("codex:gpt-6.3-astra", "claude", &known), "codex:gpt-6.3-astra");
        assert_eq!(own("default", "claude", &known), "default");
    }
}
