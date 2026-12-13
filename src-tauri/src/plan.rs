//! Ce qu'il reste du forfait, par fournisseur.
//!
//! Rien à voir avec `usage`, et les deux ne doivent surtout pas se mélanger :
//! `usage` mesure **ce que ce projet a coûté**, depuis le disque ; ici on dit
//! **ce qu'il reste avant que le travail s'arrête**, pour tout le compte.
//!
//! ## D'où viennent les chiffres
//!
//! **Des fournisseurs eux-mêmes, en passant.** Claude annonce ses limites avec
//! ses messages (`rate_limit_event`, voir `agents::claude`), Codex aussi
//! (`account/rateLimits/updated`). La brique les traduit en `Event::Limits`,
//! l'hôte les range ici (`remember`), et on garde **la dernière valeur connue**
//! sur le disque pour la jauge.
//!
//! **On ne lit pas le jeton de Claude Code**, et on n'appelle aucune adresse
//! nous-mêmes. Les événements de Claude ne donnent souvent qu'un état
//! (« autorisé », « proche », « atteint ») ; ses **pourcentages** viennent des
//! chiffres de `/usage`, demandés au SDK après chaque tour et au bouton
//! « rafraîchir » — ⚠ une fonction expérimentale du SDK, isolée dans
//! `agents::claude::usage` et `planUsage` (`sidecar/claude.mjs`). Si elle
//! échoue ou disparaît, on garde l'état : on n'invente pas de pourcentage.
//! Codex donne les siens sans tour (`account/rateLimits/read`).

use std::collections::BTreeMap;
use std::sync::Mutex;


use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// `session`, `weekly_all`, `weekly_scoped` : les noms que l'écran sait
    /// traduire ; un autre s'affiche tel quel.
    pub kind: String,
    /// `session` ou `weekly`.
    pub group: String,
    /// Utilisé, en pourcentage — absent quand le fournisseur ne l'a pas dit.
    pub percent: Option<f64>,
    /// `normal`, `warning` ou `blocked`.
    pub severity: String,
    /// Quand elle repart de zéro, RFC 3339 ; vide si on ne sait pas.
    pub resets_at: String,
    /// La portée quand la limite n'est pas générale — « Opus ».
    pub scope: Option<String>,
    /// `claude` ou `codex`.
    pub provider: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub tier: String,
    pub limits: Vec<Limit>,
    /// **Un code, jamais une phrase** : une clé de `i18n`, section `plan`.
    pub unavailable: Option<String>,
}

/// Une limite de la brique, dans la forme de l'écran.
fn shaped(provider: &str, l: &agents::Limit) -> Limit {
    let (kind, scope) = match (provider, l.kind.as_str()) {
        (_, "five_hour") | ("codex", "300min") => ("session".to_string(), None),
        (_, "seven_day") | (_, "seven_day_overage_included") | ("codex", "10080min") => {
            ("weekly_all".to_string(), None)
        }
        ("claude", "seven_day_opus") => ("weekly_scoped".to_string(), Some("Opus".to_string())),
        ("claude", "seven_day_sonnet") => ("weekly_scoped".to_string(), Some("Sonnet".to_string())),
        (_, other) if l.group == "session" => (format!("session:{other}"), None),
        (_, other) => (other.to_string(), None),
    };
    let severity = match l.status.as_deref() {
        Some("rejected") => "blocked",
        Some("allowed_warning") => "warning",
        _ if l.percent.is_some_and(|p| p >= 90.0) => "warning",
        _ => "normal",
    };
    Limit {
        kind,
        group: l.group.clone(),
        percent: l.percent.map(|p| (p * 10.0).round() / 10.0),
        severity: severity.into(),
        resets_at: l
            .resets_at
            .and_then(|s| chrono::DateTime::from_timestamp(s, 0))
            .map(|d| d.to_rfc3339())
            .unwrap_or_default(),
        scope,
        provider: provider.to_string(),
    }
}

/// Ce qu'on sait, par fournisseur puis par limite.
type Known = BTreeMap<String, BTreeMap<String, Limit>>;

static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
const FILE: &str = "plan.json";

fn path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join(FILE))
}

fn known(app: &tauri::AppHandle) -> std::sync::MutexGuard<'static, Option<Known>> {
    let mut guard = KNOWN.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_none() {
        // L'ancien fichier (le forfait lu chez Anthropic) n'a pas cette forme :
        // illisible ici, il est simplement oublié.
        *guard = Some(
            path(app)
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|raw| serde_json::from_str::<Known>(&raw).ok())
                .unwrap_or_default(),
        );
    }
    guard
}

/// Range ce qu'un fournisseur vient d'annoncer. Une limite remplace celle du
/// même nom ; les autres restent. Écrit sur le disque, pour la prochaine fois.
pub fn remember(app: &tauri::AppHandle, provider: &str, limits: &[agents::Limit]) {
    let mut guard = known(app);
    let map = guard.get_or_insert_with(Known::new);
    let mine = map.entry(provider.to_string()).or_default();
    for l in limits {
        let mut s = shaped(provider, l);
        let key = s.kind.clone() + s.scope.as_deref().unwrap_or("");
        // Un état sans pourcentage (ce que les tours de Claude rapportent)
        // ne fait pas oublier le pourcentage qu'on avait pour la même
        // fenêtre : il n'en dit simplement pas plus.
        if s.percent.is_none() {
            if let Some(old) = mine.get(&key).filter(|o| o.resets_at == s.resets_at || s.resets_at.is_empty()) {
                s.percent = old.percent;
                if s.severity == "normal" {
                    s.severity = old.severity.clone();
                }
            }
        }
        mine.insert(key, s);
    }
    if let (Some(p), Ok(raw)) = (path(app), serde_json::to_string(&*map)) {
        let _ = crate::fsx::write_atomic(p, raw);
    }
}

/// Une limite dont l'échéance est passée est repartie de zéro : son
/// pourcentage est faux, on la retire plutôt que de le montrer.
fn current(limits: Vec<Limit>) -> Vec<Limit> {
    let now = chrono::Utc::now();
    limits
        .into_iter()
        .filter(|l| {
            chrono::DateTime::parse_from_rfc3339(&l.resets_at)
                .map(|d| d > now)
                .unwrap_or(true)
        })
        .collect()
}

fn snapshot(app: &tauri::AppHandle) -> Plan {
    let guard = known(app);
    let limits: Vec<Limit> = guard
        .as_ref()
        .map(|m| m.values().flat_map(|l| l.values().cloned()).collect())
        .unwrap_or_default();
    let limits = current(limits);
    Plan {
        tier: String::new(),
        unavailable: limits.is_empty().then(|| "noLimits".to_string()),
        limits,
    }
}

/// Les derniers chiffres connus, sans rien demander à personne.
#[tauri::command]
pub fn plan_cached(app: tauri::AppHandle) -> Option<Plan> {
    let plan = snapshot(&app);
    (!plan.limits.is_empty()).then_some(plan)
}

/// Le forfait. `refresh` (le bouton) va chercher des chiffres frais, sans
/// aucun tour : Codex par `app-server`, Claude par `/usage` (expérimental).
/// Sans `refresh` (une fin de tour), on rend ce que la session vient de
/// rapporter.
///
/// **`async` is mandatory**: a process and a network call on the main thread
/// would freeze the whole window (§10).
#[tauri::command]
pub async fn plan_read(app: tauri::AppHandle, refresh: Option<bool>) -> Result<Plan, String> {
    if refresh != Some(true) {
        return Ok(snapshot(&app));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = std::env::temp_dir().to_string_lossy().to_string();
        let codex = std::thread::spawn({
            let app = app.clone();
            let cwd = cwd.clone();
            move || {
                if let Some(launcher) = crate::agent::codex_launcher() {
                    let codex = agents::codex::Codex { launcher, procs: crate::agent::app_procs() };
                    match codex.limits(&cwd) {
                        Ok(l) => remember(&app, "codex", &l),
                        Err(e) => log::warn!("[plan] limites Codex illisibles : {e}"),
                    }
                }
            }
        });
        // Repli propre : rien d'utilisable, on garde ce que les tours ont
        // rapporté (un état sans pourcentage).
        match crate::agent::claude_limits(&app, &cwd) {
            Ok(l) if !l.is_empty() => remember(&app, "claude", &l),
            Ok(_) => log::info!("[plan] Claude ne donne pas ses pourcentages : on garde l'état connu"),
            Err(e) => log::warn!("[plan] pourcentages Claude illisibles : {e}"),
        }
        let _ = codex.join();
        snapshot(&app)
    })
    .await
    .map_err(|e| format!("reading plan usage was interrupted: {e}"))
}


#[cfg(test)]
mod tests {
    use super::*;

    fn lim(kind: &str, group: &str, percent: Option<f64>, status: Option<&str>) -> agents::Limit {
        agents::Limit { kind: kind.into(), group: group.into(), percent, status: status.map(str::to_string), resets_at: Some(1_900_000_000) }
    }

    #[test]
    fn les_limites_prennent_les_noms_de_l_ecran() {
        let s = shaped("claude", &lim("five_hour", "session", None, Some("allowed")));
        assert_eq!((s.kind.as_str(), s.severity.as_str(), s.percent), ("session", "normal", None));
        let s = shaped("claude", &lim("seven_day_opus", "weekly", Some(82.0), Some("allowed_warning")));
        assert_eq!((s.kind.as_str(), s.scope.as_deref(), s.severity.as_str()), ("weekly_scoped", Some("Opus"), "warning"));
        let s = shaped("codex", &lim("10080min", "weekly", Some(3.0), None));
        assert_eq!(s.kind, "weekly_all");
        assert!(s.resets_at.starts_with("2030-"));
        assert_eq!(shaped("claude", &lim("five_hour", "session", None, Some("rejected"))).severity, "blocked");
    }
}
