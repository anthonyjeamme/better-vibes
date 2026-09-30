//! What's left of the Claude plan.
//!
//! Nothing to do with `usage`, and the two must above all not be mixed up:
//!
//! - `usage` measures **what this project cost**, in dollars, from disk. It's a
//!   local fact, final, needing nobody;
//! - here we read **what's left before work stops**. That can't be computed,
//!   it has to be asked, and it covers the whole account — every project,
//!   terminal included.
//!
//! Hence two separate commands, two separate calls, two separate sections on
//! screen. If this one fails, the local measurement stays whole.
//!
//! ## What it commits us to
//!
//! We read the account's OAuth token from Claude Code's storage and query
//! Anthropic with it — exactly the call Claude Code makes for its `/usage`, on
//! the user's account, from their machine. Nothing goes anywhere else, nothing
//! is logged, and **we never write** into Claude Code's storage: an expired
//! token leaves a section empty, it doesn't refresh itself — refreshing would
//! mean rewriting their credentials.
//!
//! The address isn't published. So it can change without warning, and that is
//! the reason for the rule that follows: **when in doubt, we show nothing.** A
//! wrong quota is worse than a missing one, because it answers “yes” to “can I
//! keep working?”.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Manager;

const ENDPOINT: &str = "https://api.anthropic.com/api/oauth/usage";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// `session`, `weekly_all`, `weekly_scoped`… As the service names it: an
    /// unknown value will show under its raw name rather than disappear.
    pub kind: String,
    /// `session` or `weekly` — which lets us group them on screen without
    /// knowing the list of `kind`s.
    pub group: String,
    pub percent: f64,
    /// `normal`, and whatever else the service cares to invent.
    pub severity: String,
    pub resets_at: String,
    /// The scope when the limit isn't general — “Fable”.
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// The tier, made readable: “Max (20x)”.
    pub tier: String,
    pub limits: Vec<Limit>,
    /// **A code, never a sentence.**
    ///
    /// §3 says it: the model produces data, the client produces the display —
    /// and a translatable sentence **is** display. Returning “session expired”
    /// from here would lock the application into one language and force us to
    /// translate in two languages instead of one.
    ///
    /// The values are the keys of `i18n/en.ts`, section `plan`.
    pub unavailable: Option<String>,
}

/// The tier as read from the credentials, rendered the way Claude Code shows
/// it. An unknown tier is returned as it came — we don't lose the information
/// on the grounds that we can't translate it.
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

/// Where Claude Code keeps its credentials — which is not the same place
/// everywhere.
///
/// A file under `~/.claude/` on Linux and Windows, and on macOS **the
/// Keychain**. We only ever read the file, so on a Mac there were no
/// credentials, therefore no limits, therefore no panel — and the panel hides
/// itself when it has nothing certain to say. Nothing was broken and nothing
/// was said either, which is the worst pair.
///
/// `security` rather than reading the keychain file: it is the supported door,
/// and the only one. It can put up a dialog the first time — the item belongs
/// to Claude Code, and macOS asks before letting another application read it.
/// That's legitimate, it happens once, and we are on a background thread
/// (`plan_read` spawns blocking), so nothing else freezes while it waits.
fn credentials() -> Result<String, &'static str> {
    let home = crate::sessions::home().ok_or("noHome")?;

    if let Ok(raw) = std::fs::read_to_string(home.join(".claude").join(".credentials.json")) {
        return Ok(raw);
    }

    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("security")
            .args(["find-generic-password", "-s", "Claude Code-credentials", "-w"])
            .output()
            .map_err(|_| "noSession")?;
        if out.status.success() {
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !raw.is_empty() {
                return Ok(raw);
            }
        }
    }

    Err("noSession")
}

/// Y a-t-il un compte Claude connecté sur cette machine ?
///
/// **`None` veut dire « on ne sait pas », et c'est une réponse.** La règle de
/// ce module — dans le doute, on ne montre rien — vaut doublement ici : la
/// réponse s'affiche sur le tout premier écran, et affirmer « pas de compte »
/// à quelqu'un qui en a un est la façon la plus sûre de le faire désinstaller.
///
/// Sur macOS les identifiants sont au trousseau, et les lire demande
/// `security`, qui peut lever une fenêtre système. À l'accueil, ce serait une
/// demande de mot de passe posée à quelqu'un qui vient d'installer et n'a
/// encore rien demandé. On lit donc le fichier, jamais le trousseau : présent,
/// il tranche ; absent sur un Mac, on ne sait pas et on se tait.
///
/// Volontairement séparé de `credentials()` : celui-là sert le panneau de
/// consommation, où l'on a le droit de déranger parce que l'humain vient de
/// cliquer pour savoir.
pub(crate) fn account() -> Option<bool> {
    // Se connecter par jeton d'environnement ne laisse **aucune trace** dans
    // le fichier : quelqu'un de parfaitement configuré s'y verrait accusé de
    // ne pas l'être. On ne sait pas, donc on se tait — la même règle que pour
    // le trousseau, pour la même raison.
    for var in ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] {
        if std::env::var_os(var).is_some_and(|v| !v.is_empty()) {
            return None;
        }
    }

    let home = crate::sessions::home()?;
    let file = home.join(".claude").join(".credentials.json");

    match std::fs::read_to_string(&file) {
        Ok(raw) => Some(
            serde_json::from_str::<serde_json::Value>(&raw)
                .ok()
                .and_then(|v| v.get("claudeAiOauth").cloned())
                .is_some(),
        ),
        // Pas de fichier : sur un Mac il peut être au trousseau, ailleurs il
        // n'y a nulle part où se cacher.
        Err(_) if cfg!(target_os = "macos") => None,
        Err(_) => Some(false),
    }
}

fn fetch() -> Plan {
    let mut out = Plan::default();

    let raw = match credentials() {
        Ok(raw) => raw,
        Err(why) => {
            out.unavailable = Some(why.into());
            return out;
        }
    };
    let Ok(creds) = serde_json::from_str::<serde_json::Value>(&raw) else {
        out.unavailable = Some("unreadable".into());
        return out;
    };
    let Some(oauth) = creds.get("claudeAiOauth") else {
        out.unavailable = Some("noAccount".into());
        return out;
    };

    // The tier is on disk: it shows even if the call fails.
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
        out.unavailable = Some("noToken".into());
        return out;
    };

    // **We do not refresh.** The refresh token is right there, but using it
    // would mean rewriting Claude Code's credentials — and we never write into
    // its storage. Expired, we say so; the user restarts Claude Code and it
    // picks up again.
    let expires = oauth
        .get("expiresAt")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as u128;
    if expires > 0 && expires < now_ms() {
        out.unavailable = Some("expired".into());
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
        out.unavailable = Some("unreachable".into());
        return out;
    };

    let status = resp.status();
    let Ok(text) = resp.body_mut().read_to_string() else {
        out.unavailable = Some("badAnswer".into());
        return out;
    };
    if status.as_u16() == 429 {
        out.unavailable = Some("rateLimited".into());
        return out;
    }
    if !status.is_success() {
        out.unavailable = Some("unreachable".into());
        return out;
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        out.unavailable = Some("badAnswer".into());
        return out;
    };

    // We read `limits`, not the fields named beside it: that array describes
    // itself, so a limit that appears tomorrow will show without us touching
    // this file. It's also what lets us invent nothing when the shape changes —
    // the list is empty, the section doesn't show.
    let Some(list) = v.get("limits").and_then(serde_json::Value::as_array) else {
        out.unavailable = Some("badAnswer".into());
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
        out.unavailable = Some("noLimits".into());
    }
    out
}

/// **Le dernier forfait lu reste sur le disque, et c'est lui qu'on montre
/// d'abord.**
///
/// L'adresse du forfait refuse d'être lue trop souvent (429), et chaque fenêtre
/// a son propre cache JS : entre les fins de tour et les fenêtres ouvertes, on
/// se faisait refuser, et le panneau n'avait plus rien à dire. Au démarrage il
/// disait « chargement » le temps d'un aller-retour réseau.
///
/// Désormais, un seul endroit décide quand on sort sur le réseau — ici, pour
/// toutes les fenêtres —, pas plus d'une fois par [`GAP`], et on se tait
/// [`BACKOFF`] après un refus. Entre deux, on rend ce qu'on sait.
const FILE: &str = "plan.json";
const GAP: Duration = Duration::from_secs(60);
const BACKOFF: Duration = Duration::from_secs(5 * 60);

struct Memo {
    /// Le dernier forfait **avec des chiffres**.
    known: Option<Plan>,
    /// Ce que la dernière sortie réseau a rendu, chiffres ou motif.
    last: Option<Plan>,
    tried: Option<Instant>,
    quiet_until: Option<Instant>,
}

static MEMO: Mutex<Memo> = Mutex::new(Memo {
    known: None,
    last: None,
    tried: None,
    quiet_until: None,
});

fn path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join(FILE))
}

/// Une limite dont l'échéance est passée est repartie de zéro : son
/// pourcentage est faux, on la retire plutôt que de le montrer.
fn current(mut plan: Plan) -> Plan {
    let now = chrono::Utc::now();
    plan.limits.retain(|l| {
        chrono::DateTime::parse_from_rfc3339(&l.resets_at)
            .map(|d| d > now)
            .unwrap_or(true)
    });
    plan
}

fn known(app: &tauri::AppHandle, memo: &mut Memo) -> Option<Plan> {
    if memo.known.is_none() {
        memo.known = path(app)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<Plan>(&raw).ok());
    }
    memo.known.clone().map(current).filter(|p| !p.limits.is_empty())
}

/// Les derniers chiffres connus, sans réseau : ce que le panneau montre avant
/// même d'avoir demandé. `None` si l'on n'a jamais rien lu.
#[tauri::command]
pub fn plan_cached(app: tauri::AppHandle) -> Option<Plan> {
    let mut memo = MEMO.lock().ok()?;
    known(&app, &mut memo)
}

fn read(app: &tauri::AppHandle) -> Plan {
    let now = Instant::now();
    {
        let Ok(mut memo) = MEMO.lock() else {
            return fetch();
        };
        let quiet = memo.quiet_until.is_some_and(|t| now < t);
        let recent = memo.tried.is_some_and(|t| now.duration_since(t) < GAP);
        if quiet || recent {
            let last = memo.last.clone().unwrap_or_default();
            return merge(app, &mut memo, last);
        }
        memo.tried = Some(now);
    }

    let fresh = fetch();

    let Ok(mut memo) = MEMO.lock() else {
        return fresh;
    };
    memo.last = Some(fresh.clone());
    if fresh.unavailable.as_deref() == Some("rateLimited") {
        memo.quiet_until = Some(Instant::now() + BACKOFF);
    }
    if !fresh.limits.is_empty() {
        if let (Some(p), Ok(raw)) = (path(app), serde_json::to_string(&fresh)) {
            let _ = std::fs::write(p, raw);
        }
        memo.known = Some(fresh.clone());
        return fresh;
    }
    merge(app, &mut memo, fresh)
}

/// Une lecture sans chiffres n'efface pas ceux qu'on avait : on les rend,
/// marqués du motif qui dit pourquoi ils n'ont pas été relus.
fn merge(app: &tauri::AppHandle, memo: &mut Memo, fresh: Plan) -> Plan {
    if !fresh.limits.is_empty() {
        return current(fresh);
    }
    match known(app, memo) {
        Some(k) => Plan {
            tier: if fresh.tier.is_empty() { k.tier } else { fresh.tier },
            limits: k.limits,
            unavailable: fresh.unavailable,
        },
        None => fresh,
    }
}

/// **`async` is mandatory.** A network call on the main thread freezes the
/// whole window until it answers (charter §10).
#[tauri::command]
pub async fn plan_read(app: tauri::AppHandle) -> Result<Plan, String> {
    tauri::async_runtime::spawn_blocking(move || read(&app))
        .await
        .map_err(|e| format!("reading plan usage was interrupted: {e}"))
}
