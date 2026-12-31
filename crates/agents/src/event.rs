//! Ce qu'un agent dit pendant qu'il travaille, dans **notre** format.
//!
//! Chaque fournisseur traduit son protocole vers ces événements, et l'interface
//! ne lit qu'eux. C'est la frontière : au-dessus, personne ne sait si c'est
//! Claude ou Codex qui parle.
//!
//! Sérialisés en JSON tels quels pour l'interface, d'où les noms en
//! `camelCase` des champs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    /// Un morceau de ce que l'agent répond. Les morceaux s'ajoutent.
    Text { text: String },
    /// Un morceau de son raisonnement, quand le fournisseur le montre.
    Thought { text: String },
    /// Un appel d'outil, **annoncé ou mis à jour** : l'identifiant le désigne,
    /// et seuls les champs présents changent.
    Tool(Tool),
    /// L'agent réécrit sa mémoire.
    Compaction {
        state: Phase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// La liste de ce qu'il compte faire, entière à chaque fois.
    Plan { entries: Vec<PlanEntry> },
    /// Les réglages de la session (modèle, effort, mode), entiers à chaque fois.
    Config { options: Vec<ConfigOption> },
    /// Les commandes qu'il comprend (`/compact`…), entières à chaque fois.
    Commands { commands: Vec<SlashCommand> },
    /// Où en sont les limites du forfait, telles que le fournisseur les donne
    /// en passant. On garde la dernière valeur connue pour la jauge.
    Limits { limits: Vec<Limit> },
    /// Le fournisseur réessaie un appel qui a échoué (surcharge, réseau) :
    /// le tour n'est pas mort, il attend.
    Retry {
        attempt: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Le remplissage de sa fenêtre de contexte.
    Usage {
        used: u64,
        size: u64,
        /// Ce que la conversation a coûté jusqu'ici, en dollars, quand le
        /// fournisseur le compte.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost: Option<f64>,
    },
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Running,
    Done,
    Failed,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

/// Un appel d'outil. Tout est facultatif sauf l'identifiant : une mise à jour
/// ne porte que ce qui a changé.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ToolStatus>,
    /// La valeur dont parle l'appel : un chemin, un motif, une commande.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    /// Ce que l'agent dit que l'appel fait, quand il le dit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub said: Option<String>,
    /// Tout ce avec quoi il a été appelé, lisible, pour le pli.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    /// Le genre de sous-agent lancé, quand l'appel en lance un.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Une commande shell : c'est ce qui fait regarder git avant et après.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shell: bool,
    /// L'outil MCP appelé, quand c'en est un — le serveur et le nom, séparés,
    /// quelle que soit la façon dont le fournisseur les colle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<McpRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diffs: Vec<Diff>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct McpRef {
    pub server: String,
    pub tool: String,
}

/// Un fichier changé par un appel.
///
/// Deux formes : avant/après (`oldText`/`newText`), ou un patch unifié quand
/// le fournisseur ne donne que lui (`patch`). L'interface montre ce qu'elle a.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    pub path: String,
    #[serde(default)]
    pub old_text: String,
    #[serde(default)]
    pub new_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
}

/// Une limite du forfait.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// Ce que la limite compte, tel que le fournisseur le nomme
    /// (`five_hour`, `seven_day`, `primary`…).
    pub kind: String,
    /// `session` ou `weekly` : de quoi ranger les limites sans connaître la
    /// liste des `kind`.
    pub group: String,
    /// Utilisé, en pourcentage. Absent quand le fournisseur ne donne qu'un
    /// état (« proche », « atteinte ») : on ne l'invente pas.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    /// `allowed`, `allowed_warning`, `rejected`… tel quel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Quand elle repart de zéro, en secondes depuis 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PlanEntry {
    pub text: String,
    /// `pending`, `in_progress` ou `completed`.
    pub status: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigOption {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_value: Option<String>,
    pub options: Vec<ConfigChoice>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ConfigChoice {
    pub value: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SlashCommand {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Ce qu'un tour a consommé, **ce tour-là**. Les cumuls sont à l'appelant.
///
/// Comptabilité d'Anthropic, que les autres rejoignent : `input` n'inclut pas
/// ce qui a été lu du cache, l'entrée totale est la somme des trois.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

/// La fin d'un tour réussi.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnDone {
    /// `end_turn`, `cancelled`, `max_tokens`… tel que le fournisseur le dit.
    pub stop_reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TurnUsage>,
}

/// Comment un tour finit. L'erreur est gardée **telle quelle** : un objet
/// JSON-RPC, ou une phrase de chez nous — l'interface sait lire les deux.
pub type TurnOutcome = Result<TurnDone, Value>;

/// Une demande d'autorisation, prête à montrer.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Permission {
    /// Le numéro que l'on rendra avec la réponse. Donné par la session, pas
    /// par le fournisseur : chacun numérote à sa façon.
    pub request_id: i64,
    pub title: String,
    /// La commande shell en jeu, quand c'en est une : c'est sur elle que
    /// portent les règles du projet (pas de `git push`, pas de service lancé
    /// à la main).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// L'outil, par son nom chez le moteur, et le fichier qu'il vise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub options: Vec<PermissionOption>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: PermissionKind,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

impl PermissionKind {
    pub fn allows(self) -> bool {
        matches!(self, Self::AllowOnce | Self::AllowAlways)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn un_outil_ne_porte_que_ce_qui_est_dit() {
        let e = Event::Tool(Tool {
            id: "t1".into(),
            status: Some(ToolStatus::Completed),
            ..Default::default()
        });
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            json!({ "kind": "tool", "id": "t1", "status": "completed" })
        );
    }

    #[test]
    fn le_texte_garde_sa_forme() {
        let e = Event::Text { text: "ok".into() };
        assert_eq!(serde_json::to_value(&e).unwrap(), json!({ "kind": "text", "text": "ok" }));
    }
}
