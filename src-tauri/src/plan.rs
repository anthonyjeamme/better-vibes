//! Ce qu'il reste du forfait Claude.
//!
//! Rien à voir avec `usage`, et les deux ne doivent surtout pas se mélanger :
//!
//! - `usage` mesure **ce que ce projet a coûté**, en dollars, depuis le disque.
//!   C'est un fait local, définitif, qui n'a besoin de personne ;
//! - ici on lit **ce qu'il reste avant de ne plus pouvoir travailler**. Ça ne
//!   se calcule pas, ça se demande, et ça concerne le compte entier — tous
//!   projets, y compris le terminal.
//!
//! D'où deux commandes séparées, deux appels séparés, deux sections séparées à
//! l'écran. Si celle-ci échoue, la mesure locale reste entière.
//!
//! ## Ce que ça engage
//!
//! On lit le jeton OAuth du compte dans le stockage de Claude Code et on
//! interroge Anthropic avec — exactement l'appel que Claude Code fait pour son
//! `/usage`, sur le compte de l'utilisateur, depuis sa machine. Rien ne part
//! ailleurs, rien n'est journalisé, et **on n'écrit jamais** dans le stockage de
//! Claude Code : un jeton périmé rend une section vide, il ne se rafraîchit pas
//! tout seul — rafraîchir voudrait dire réécrire ses identifiants.
//!
//! L'adresse n'est pas publiée. Elle peut donc changer sans prévenir, et c'est
//! la raison de la règle qui suit : **en cas de doute, on n'affiche rien.** Un
//! quota faux est pire qu'un quota absent, parce qu'il répond « oui » à « est-ce
//! que je peux continuer à travailler ? ».

use std::time::Duration;

use serde::Serialize;

const ENDPOINT: &str = "https://api.anthropic.com/api/oauth/usage";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// `session`, `weekly_all`, `weekly_scoped`… Tel que le service le nomme :
    /// une valeur inconnue s'affichera sous son nom brut plutôt que de
    /// disparaître.
    pub kind: String,
    /// `session` ou `weekly` — ce qui permet de les regrouper à l'écran sans
    /// connaître la liste des `kind`.
    pub group: String,
    pub percent: f64,
    /// `normal`, et ce que le service voudra bien inventer d'autre.
    pub severity: String,
    pub resets_at: String,
    /// Le périmètre quand la limite n'est pas générale — « Fable ».
    pub scope: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// Le palier, rendu lisible : « Max (20x) ».
    pub tier: String,
    pub limits: Vec<Limit>,
    /// Pourquoi il n'y a rien à montrer, quand c'est le cas. On le dit : une
    /// section vide sans explication se lit comme une panne de l'application.
    pub unavailable: Option<String>,
}

/// Le palier tel qu'on le lit dans les identifiants, rendu comme Claude Code
/// l'affiche. Un palier inconnu est rendu tel quel — on ne perd pas
/// l'information sous prétexte qu'on ne sait pas la traduire.
fn tier_label(tier: &str, subscription: &str) -> String {
    match tier {
        "default_claude_max_20x" => "Max (20x)".into(),
        "default_claude_max_5x" => "Max (5x)".into(),
        t if t.contains("pro") => "Pro".into(),
        "" => subscription.to_string(),
        t => t.to_string(),
    }
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn fetch() -> Plan {
    let mut out = Plan::default();

    let Some(home) = crate::sessions::home() else {
        out.unavailable = Some("dossier personnel introuvable".into());
        return out;
    };
    let Ok(raw) = std::fs::read_to_string(home.join(".claude").join(".credentials.json")) else {
        out.unavailable = Some("aucune session Claude Code sur cette machine".into());
        return out;
    };
    let Ok(creds) = serde_json::from_str::<serde_json::Value>(&raw) else {
        out.unavailable = Some("identifiants illisibles".into());
        return out;
    };
    let Some(oauth) = creds.get("claudeAiOauth") else {
        out.unavailable = Some("pas de compte Claude connecté".into());
        return out;
    };

    // Le palier est sur le disque : il s'affiche même si l'appel échoue.
    out.tier = tier_label(
        oauth
            .get("rateLimitTier")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(""),
        oauth
            .get("subscriptionType")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(""),
    );

    let Some(token) = oauth.get("accessToken").and_then(serde_json::Value::as_str) else {
        out.unavailable = Some("pas de jeton d'accès".into());
        return out;
    };

    // **On ne rafraîchit pas.** Le jeton de rafraîchissement est là, mais s'en
    // servir voudrait dire réécrire les identifiants de Claude Code — et on
    // n'écrit jamais dans son stockage. Périmé, on le dit ; l'utilisateur
    // relance Claude Code et ça repart.
    let expires = oauth
        .get("expiresAt")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as u128;
    if expires > 0 && expires < now_ms() {
        out.unavailable = Some("session Claude expirée — relance Claude Code".into());
        return out;
    }

    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .build()
        .into();

    let Ok(mut resp) = agent
        .get(ENDPOINT)
        .header("Authorization", &format!("Bearer {token}"))
        .header("anthropic-beta", "oauth-2025-04-20")
        .call()
    else {
        out.unavailable = Some("Anthropic injoignable".into());
        return out;
    };

    let status = resp.status();
    let Ok(text) = resp.body_mut().read_to_string() else {
        out.unavailable = Some("réponse illisible".into());
        return out;
    };
    if !status.is_success() {
        out.unavailable = Some(format!("Anthropic a répondu {status}"));
        return out;
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        out.unavailable = Some("réponse illisible".into());
        return out;
    };

    // On lit `limits`, pas les champs nommés à côté : ce tableau se décrit
    // lui-même, donc une limite qui apparaîtra demain s'affichera sans qu'on
    // touche à ce fichier. C'est aussi ce qui permet de ne rien inventer quand
    // la forme change — la liste est vide, la section ne s'affiche pas.
    let Some(list) = v.get("limits").and_then(serde_json::Value::as_array) else {
        out.unavailable = Some("format de réponse inattendu".into());
        return out;
    };

    for l in list {
        let s = |k: &str| {
            l.get(k)
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let Some(percent) = l.get("percent").and_then(serde_json::Value::as_f64) else {
            continue;
        };
        out.limits.push(Limit {
            kind: s("kind"),
            group: s("group"),
            percent,
            severity: s("severity"),
            resets_at: s("resets_at"),
            scope: l
                .pointer("/scope/model/display_name")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
        });
    }

    if out.limits.is_empty() {
        out.unavailable = Some("aucune limite rapportée".into());
    }
    out
}

/// **`async` obligatoire.** Un appel réseau sur le fil principal gèle la
/// fenêtre entière le temps qu'il réponde (charte §10).
#[tauri::command]
pub async fn plan_read() -> Result<Plan, String> {
    tauri::async_runtime::spawn_blocking(fetch)
        .await
        .map_err(|e| format!("lecture du forfait interrompue : {e}"))
}
