//! What you need to know when “it doesn't work”.
//!
//! Not an “about” box: a **diagnostic**. A logo and a version number are
//! ceremony; what was really missing showed up the day someone else installed
//! the application. When they say “it doesn't work”, there is currently no way
//! to know what they have.
//!
//! Four facts, and three of them are the known first-launch failures:
//! better-vibes requires **Claude Code** installed (see `acp.rs` — we don't
//! bundle it, it's a quarter of a gigabyte the user already has), **Node**,
//! for the ACP adapter, and Claude Code **signed in**. Without Node, the only
//! thing we showed was “cannot start the agent: program not found”, in French,
//! inside an English interface, without saying what to install. Without a
//! sign-in, we showed “no answer for `initialize`” after a two-minute wait —
//! worse, because it names a symptom of ours rather than the thing to do.

use serde::Serialize;

#[derive(Serialize)]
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    /// **The one the updater compares.** It comes from `tauri.conf.json`, which
    /// wins over `CARGO_PKG_VERSION` — the two drifted apart once, and showing
    /// the other would have been worse than showing nothing.
    pub version: String,
    pub claude: Requirement,
    pub node: Requirement,
    /// Le compte connecté — **absent quand on ne sait pas**.
    ///
    /// Les deux autres sont des faits qu'on constate ; celui-ci se déduit d'un
    /// fichier qui peut être ailleurs (voir `plan::account`). Une ligne muette
    /// vaut mieux qu'une ligne qui accuse à tort : c'est le premier écran, et
    /// on n'y a droit qu'à une seule impression.
    pub account: Option<Requirement>,
}

/// **`async` is mandatory.** We query `node --version`, so we spawn a process
/// and wait for it: on the main thread, the whole window would wait with it
/// (charter §10).
#[tauri::command]
pub async fn about(app: tauri::AppHandle) -> About {
    let version = app.package_info().version.to_string();

    let claude = match crate::acp::claude_exe() {
        Some(p) => Requirement {
            ok: true,
            detail: p.to_string_lossy().to_string(),
            fix: String::new(),
        },
        None => Requirement {
            ok: false,
            detail: "not found".into(),
            fix: "Install it from claude.com/download, then restart better-vibes.".into(),
        },
    };

    let node = tauri::async_runtime::spawn_blocking(node_version)
        .await
        .unwrap_or(None);
    let node = match node {
        Some(v) => Requirement {
            ok: true,
            detail: v,
            fix: String::new(),
        },
        None => Requirement {
            ok: false,
            detail: "not found".into(),
            fix: "The ACP adapter runs on Node. Install it from nodejs.org, then restart better-vibes.".into(),
        },
    };

    /* **Le troisième échec du premier lancement, et le plus muet.**
     *
     * Claude Code installé mais jamais connecté démarre quand même : il pose
     * sa question de mise en route sur son entrée standard, qui est chez nous
     * le tuyau du protocole. Il attend une réponse d'humain qui ne viendra
     * pas, on attend une réponse de machine qui ne viendra pas non plus, et
     * l'écran affiche « no answer for `initialize` » deux minutes plus tard —
     * un symptôme qui ne nomme ni la cause ni le geste.
     *
     * Il ne suffit pas de savoir que le binaire est là : il faut savoir qu'il
     * peut parler. */
    let account = crate::acp::claude_exe().and(crate::plan::account()).map(|yes| {
        if yes {
            Requirement {
                ok: true,
                detail: "connected".into(),
                fix: String::new(),
            }
        } else {
            Requirement {
                ok: false,
                detail: "no account".into(),
                fix: "Run `claude` once in a terminal and sign in — it asks on first launch, \
                      and better-vibes cannot answer for you. Then come back."
                    .into(),
            }
        }
    });

    About {
        version,
        claude,
        node,
        account,
    }
}

/// **Found the same way it is launched.** The check used to run a bare `node`,
/// so it answered about the `PATH` we inherited rather than about the machine —
/// and told someone who had just typed `node` in a terminal that they didn't
/// have it. Diagnosing something differently from how you use it is how a
/// diagnostic starts lying.
fn node_version() -> Option<String> {
    use std::process::Command;
    let exe = crate::acp::node_exe()?;
    let mut cmd = Command::new(&exe);
    cmd.arg("--version");

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    // The path as well as the version: when something goes wrong it is the
    // *which* that answers, not the *whether* — two Nodes on a machine is the
    // normal state of a developer's laptop.
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty()).then(|| format!("{v} — {}", exe.display()))
}
