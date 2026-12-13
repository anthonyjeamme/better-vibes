//! Les agents ponctuels : une question, une réponse, et rien de gardé.
//!
//! Un titre de conversation, une relecture avant de pousser, le tri d'une
//! tâche : ce n'est pas une conversation. La session est **jetable**
//! (`Start::ephemeral`) : elle ne laisse rien dans les sessions à reprendre.
//! Toute demande d'autorisation est refusée — une analyse n'a pas à écrire ni
//! à exécuter ; lire, elle le peut sans rien demander.
//!
//! On ne demande pas un modèle mais une **allure** : « rapide » ou « solide ».
//! Chaque fournisseur la traduit à sa façon (`tier_config`).

use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::event::{Event, Limit, Permission, TurnUsage};
use crate::session::{Host, Provider, Start, Verdict};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// Une tâche simple et fréquente : un titre, un tri.
    Fast,
    /// Une tâche qui demande du jugement : une relecture, un découpage.
    Solid,
}

impl Tier {
    /// Lit l'ancienne façon de dire : un nom de modèle Claude.
    pub fn from_alias(alias: Option<&str>) -> Tier {
        match alias {
            Some("haiku") => Tier::Fast,
            _ => Tier::Solid,
        }
    }
}

/// Les réglages qui donnent cette allure chez ce fournisseur.
///
/// Claude : Haiku pour aller vite, Sonnet pour réfléchir. Codex : le modèle
/// par défaut du compte, effort bas ou moyen — ses modèles changent de nom
/// d'un mois à l'autre, l'effort reste.
pub fn tier_config(provider: &str, tier: Tier) -> Vec<(String, String)> {
    let pair = |k: &str, v: &str| (k.to_string(), v.to_string());
    match (provider, tier) {
        ("codex", Tier::Fast) => vec![pair("effort", "low")],
        ("codex", Tier::Solid) => vec![pair("effort", "medium")],
        (_, Tier::Fast) => vec![pair("model", "haiku")],
        (_, Tier::Solid) => vec![pair("model", "sonnet")],
    }
}

/// Ce qu'un agent ponctuel rend.
#[derive(Debug, Clone, Default)]
pub struct Answer {
    pub text: String,
    pub usage: Option<TurnUsage>,
    /// Les limites du forfait apprises en passant : de quoi rafraîchir la
    /// jauge sans rien demander de plus.
    pub limits: Vec<Limit>,
}

#[derive(Default)]
struct Collect {
    text: Mutex<String>,
    limits: Mutex<Vec<Limit>>,
}

impl Host for Collect {
    fn event(&self, e: Event) {
        match e {
            Event::Text { text } => self.text.lock().unwrap_or_else(|p| p.into_inner()).push_str(&text),
            Event::Limits { limits } => *self.limits.lock().unwrap_or_else(|p| p.into_inner()) = limits,
            _ => {}
        }
    }
    fn permission(&self, p: &Permission) -> Verdict {
        log::warn!("[oneshot] refus de « {} » (analyse en lecture seule)", p.title);
        Verdict::Refuse
    }
    fn elicitation(&self, _: i64, _: &Value) -> Option<Value> {
        Some(json!({ "action": "decline" }))
    }
    fn closed(&self) {}
    fn trusted(&self) -> bool {
        false
    }
}

/// Pose une question à un agent jetable et rend sa réponse.
pub fn ask(provider: &dyn Provider, cwd: &str, prompt: &str, tier: Tier, timeout: Duration) -> Result<Answer, String> {
    let host = Arc::new(Collect::default());
    let started = provider.start(
        Start {
            cwd: cwd.to_string(),
            root: cwd.to_string(),
            resume: None,
            mcp: vec![],
            config: tier_config(provider.id(), tier),
            trusted: false,
            ephemeral: true,
        },
        host.clone(),
    )?;
    let session = started.session;
    let outcome = session
        .prompt(None, prompt)
        .and_then(|rx| match rx.recv_timeout(timeout) {
            Ok(Ok(done)) => Ok(done.usage),
            Ok(Err(e)) => Err(crate::rpc::error_text(&e)),
            Err(RecvTimeoutError::Timeout) => Err(format!("pas de réponse en {} s", timeout.as_secs())),
            Err(RecvTimeoutError::Disconnected) => Err("l'agent s'est arrêté".into()),
        });
    session.kill_now();
    let usage = outcome?;
    let text = host.text.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let limits = host.limits.lock().unwrap_or_else(|p| p.into_inner()).clone();
    Ok(Answer { text, usage, limits })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chaque_fournisseur_traduit_l_allure() {
        assert_eq!(tier_config("claude", Tier::Fast), vec![("model".into(), "haiku".into())]);
        assert_eq!(tier_config("codex", Tier::Solid), vec![("effort".into(), "medium".into())]);
        assert_eq!(Tier::from_alias(Some("haiku")), Tier::Fast);
        assert_eq!(Tier::from_alias(Some("sonnet")), Tier::Solid);
    }
}

/// Un hôte qui ne garde rien et refuse tout : pour une session ouverte
/// seulement pour poser une question au fournisseur, sans tour.
pub struct Quiet;

impl Host for Quiet {
    fn event(&self, _: Event) {}
    fn permission(&self, _: &Permission) -> Verdict {
        Verdict::Refuse
    }
    fn elicitation(&self, _: i64, _: &Value) -> Option<Value> {
        Some(json!({ "action": "decline" }))
    }
    fn closed(&self) {}
    fn trusted(&self) -> bool {
        false
    }
}
