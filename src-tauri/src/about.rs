//! Ce qu'il faut savoir quand « ça marche pas ».
//!
//! Pas une boîte « À propos » : un **diagnostic**. Un logo et un numéro de
//! version sont de la cérémonie ; ce qui manquait vraiment est apparu le jour
//! où quelqu'un d'autre a installé l'application. Quand il dit « ça marche
//! pas », il n'y a aujourd'hui aucun moyen de savoir ce qu'il a.
//!
//! Trois faits, et deux d'entre eux sont les causes connues d'échec au premier
//! lancement : better-vibes exige **Claude Code** installé (§ `acp.rs` — on ne
//! l'embarque pas, c'est un quart de gigaoctet que l'utilisateur a déjà) et
//! **Node**, pour l'adaptateur ACP. Sans Node, la seule chose qu'on affichait
//! était « lancement de l'agent impossible : program not found », en français,
//! dans une interface anglaise, sans dire quoi installer.

use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirement {
    /// Trouvé ou non. C'est la seule chose qui compte au premier coup d'œil.
    pub ok: bool,
    /// Où, ou quelle version — de quoi vérifier qu'on parle du bon binaire.
    pub detail: String,
    /// Quoi faire quand ce n'est pas là. Vide si tout va bien.
    pub fix: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    /// **Celle que l'updater compare.** Elle vient de `tauri.conf.json`, qui
    /// l'emporte sur `CARGO_PKG_VERSION` — les deux ont dérivé une fois, et
    /// afficher l'autre aurait été pire que de ne rien afficher.
    pub version: String,
    pub claude: Requirement,
    pub node: Requirement,
}

/// **`async` obligatoire.** On interroge `node --version`, donc on lance un
/// processus et on l'attend : sur le fil principal, toute la fenêtre attendrait
/// avec (charte §10).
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

    About {
        version,
        claude,
        node,
    }
}

fn node_version() -> Option<String> {
    use std::process::Command;
    let mut cmd = Command::new("node");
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
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty()).then_some(v)
}
