//! What you need to know when “it doesn't work”.
//!
//! Not an “about” box: a **diagnostic**, and the first screen of a first
//! launch. better-vibes drives agents it doesn't ship: **Claude Code**, **Codex**,
//! or both. One of them, installed and signed in, is enough; **Node** is
//! needed by both (the Claude bridge runs on it, and the npm install of Codex
//! too).
//!
//! **Signed in, without reading anybody's token.** Claude Code answers for
//! itself (`claude auth status --json`); Codex tells us through `app-server`
//! (`account/read`). We ask, we don't dig into their credential files.

use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Requirement {
    /// Found or not. That's the only thing that matters at first glance.
    pub ok: bool,
    /// Where, or which version — enough to check we're talking about the
    /// right binary.
    pub detail: String,
    /// What to do when it isn't there. Empty when all is well.
    pub fix: String,
}

/// Un fournisseur : installé, puis connecté — l'ordre dans lequel ça casse.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    /// `claude` ou `codex`.
    pub id: String,
    pub name: String,
    pub installed: Requirement,
    /// Absent quand il n'est pas installé : on ne sait rien demander.
    pub account: Option<Requirement>,
    /// Le forfait, quand le fournisseur le dit (« max », « plus »…).
    pub plan: Option<String>,
    /// Installé et connecté : on peut travailler avec.
    pub usable: bool,
    /// La commande qui connecte, à taper dans un terminal.
    pub login_command: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    /// **The one the updater compares.** It comes from `tauri.conf.json`.
    pub version: String,
    pub node: Requirement,
    pub providers: Vec<Provider>,
    /// Au moins un fournisseur utilisable, et Node : on peut commencer.
    pub usable: bool,
}

fn found(detail: String) -> Requirement {
    Requirement { ok: true, detail, fix: String::new() }
}

fn missing(detail: &str, fix: &str) -> Requirement {
    Requirement { ok: false, detail: detail.into(), fix: fix.into() }
}

/// Lance une commande et rend sa sortie standard, **dans un délai** : une
/// commande qui attend une réponse d'humain ne doit pas tenir l'écran.
fn output(mut cmd: std::process::Command, max: Duration) -> Option<String> {
    use std::process::Stdio;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let until = Instant::now() + max;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Ce que `claude auth status --json` dit de la connexion. Ni l'adresse ni
/// l'organisation ne sortent d'ici : on n'en a pas besoin.
fn claude_account(raw: &str) -> (Requirement, Option<String>) {
    let v: Value = serde_json::from_str(raw.trim()).unwrap_or(Value::Null);
    let login = "claude auth login";
    if v.get("loggedIn").and_then(Value::as_bool) != Some(true) {
        return (
            missing("not signed in", &format!("Run `{login}` in a terminal, sign in in the browser, then check again.")),
            None,
        );
    }
    let plan = v.get("subscriptionType").and_then(Value::as_str).map(str::to_string);
    let method = v.get("authMethod").and_then(Value::as_str).unwrap_or("");
    // Une clé d'API fait payer à l'usage : l'atelier la retire de
    // l'environnement de l'agent (voir `sidecar/claude.mjs`). Connecté par
    // elle seule, Claude Code ne marcherait donc pas ici.
    if method.to_lowercase().contains("key") || method == "console" {
        return (
            missing(
                &format!("signed in with an API key ({method})"),
                &format!("better-vibes stays on a Claude subscription. Run `{login}` and sign in with your claude.ai account."),
            ),
            plan,
        );
    }
    (found(format!("signed in ({})", if method.is_empty() { "claude.ai" } else { method })), plan)
}

fn claude() -> Provider {
    let login_command = "claude auth login".to_string();
    let Some(exe) = crate::agent::claude_exe() else {
        return Provider {
            id: "claude".into(),
            name: "Claude Code".into(),
            installed: missing("not found", "Install it from claude.com/download, then check again."),
            account: None,
            plan: None,
            usable: false,
            login_command,
        };
    };
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(["auth", "status", "--json"]);
    let (account, plan) = match output(cmd, Duration::from_secs(20)) {
        Some(raw) => claude_account(&raw),
        // Pas de réponse : on ne sait pas, et on ne l'affirme pas.
        None => (missing("unknown", "`claude auth status` did not answer. Run `claude auth login` in a terminal."), None),
    };
    Provider {
        id: "claude".into(),
        name: "Claude Code".into(),
        installed: found(exe.to_string_lossy().to_string()),
        usable: account.ok,
        account: Some(account),
        plan,
        login_command,
    }
}

fn codex() -> Provider {
    let login_command = "codex login".to_string();
    let Some(launcher) = crate::agent::codex_launcher() else {
        return Provider {
            id: "codex".into(),
            name: "Codex".into(),
            installed: missing("not found", "Install it with `npm i -g @openai/codex` (Node needed), then check again."),
            account: None,
            plan: None,
            usable: false,
            login_command,
        };
    };
    let where_ = launcher.args.last().cloned().unwrap_or_else(|| launcher.program.to_string_lossy().to_string());
    let probe = agents::codex::Codex { launcher, procs: crate::agent::app_procs() };
    let cwd = std::env::temp_dir().to_string_lossy().to_string();
    let (account, plan) = match probe.account(&cwd) {
        Ok(Some(a)) if a.kind == "chatgpt" => (found("signed in (ChatGPT)".into()), a.plan),
        Ok(Some(a)) => (
            missing(
                &format!("signed in with {}", a.kind),
                "better-vibes stays on a ChatGPT subscription. Sign in with your ChatGPT account.",
            ),
            None,
        ),
        Ok(None) => (missing("not signed in", "Sign in with your ChatGPT account."), None),
        Err(e) => (missing("unknown", &format!("Codex did not answer ({e}).")), None),
    };
    Provider {
        id: "codex".into(),
        name: "Codex".into(),
        installed: found(where_),
        usable: account.ok,
        account: Some(account),
        plan,
        login_command,
    }
}

/// **`async` is mandatory.** We start processes and wait for them: on the
/// main thread, the whole window would wait with them (charter §10).
#[tauri::command]
pub async fn about(app: tauri::AppHandle) -> About {
    let version = app.package_info().version.to_string();
    let (node, providers) = tauri::async_runtime::spawn_blocking(|| {
        // Les deux fournisseurs en même temps : chacun lance un processus.
        let codex = std::thread::spawn(codex);
        let claude = claude();
        let codex = codex.join().unwrap_or_else(|_| Provider {
            id: "codex".into(),
            name: "Codex".into(),
            installed: missing("unknown", ""),
            account: None,
            plan: None,
            usable: false,
            login_command: "codex login".into(),
        });
        (node_version(), vec![claude, codex])
    })
    .await
    .unwrap_or((None, vec![]));

    let node = match node {
        Some(v) => found(v),
        None => missing(
            "not found",
            "The Claude bridge and Codex run on Node. Install it from nodejs.org, then check again.",
        ),
    };
    let usable = node.ok && providers.iter().any(|p| p.usable);
    About { version, node, providers, usable }
}

/// Se connecter à Codex : la page de connexion s'ouvre dans le navigateur, et
/// la commande rend la main quand la personne a fini (ou au bout de cinq
/// minutes).
#[tauri::command]
pub async fn codex_login(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = crate::agent::codex_launcher().ok_or("Codex is not installed")?;
        let codex = agents::codex::Codex { launcher, procs: crate::agent::app_procs() };
        let cwd = std::env::temp_dir().to_string_lossy().to_string();
        let account = codex.login(
            &cwd,
            |url| {
                use tauri_plugin_opener::OpenerExt;
                if let Err(e) = app.opener().open_url(url, None::<&str>) {
                    log::warn!("[about] page de connexion Codex non ouverte : {e}");
                }
            },
            Duration::from_secs(300),
        )?;
        Ok(account.and_then(|a| a.plan))
    })
    .await
    .map_err(|e| format!("connexion interrompue : {e}"))?
}

/// **Found the same way it is launched.** Diagnosing something differently
/// from how you use it is how a diagnostic starts lying.
fn node_version() -> Option<String> {
    let exe = crate::agent::node_exe()?;
    let mut cmd = std::process::Command::new(&exe);
    cmd.arg("--version");
    let v = output(cmd, Duration::from_secs(10))?.trim().to_string();
    // The path as well as the version: two Nodes on a machine is the normal
    // state of a developer's laptop.
    (!v.is_empty()).then(|| format!("{v} — {}", exe.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_connecte_sur_le_forfait() {
        let (r, plan) = claude_account(r#"{ "loggedIn": true, "authMethod": "claude.ai", "subscriptionType": "max", "email": "x@y.z" }"#);
        assert!(r.ok);
        assert!(!r.detail.contains('@'), "l'adresse ne sort pas : {}", r.detail);
        assert_eq!(plan.as_deref(), Some("max"));
    }

    #[test]
    fn claude_pas_connecte_ou_par_cle() {
        assert!(!claude_account(r#"{ "loggedIn": false }"#).0.ok);
        assert!(!claude_account("pas du json").0.ok);
        assert!(!claude_account(r#"{ "loggedIn": true, "authMethod": "apiKey" }"#).0.ok);
    }
}
