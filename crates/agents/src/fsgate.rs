//! La porte des fichiers que l'agent nous demande de lire ou d'écrire.
//!
//! C'est nous qui touchons le disque, pas lui : quand un fournisseur passe par
//! nous pour un fichier (ACP le fait), c'est le seul endroit où il obtient un
//! fichier par notre main. Sans porte, il obtenait n'importe lequel de la
//! machine — `~/.ssh`, `%APPDATA%`, le coffre d'un autre projet — alors que la
//! session a déclaré un dossier et un seul.

use std::path::{Component, Path, PathBuf};

/// Ce qu'on répond à un chemin qui sort du projet. Le refus **dit pourquoi** :
/// sans raison, l'agent réessaie le même chemin autrement.
pub const OUTSIDE: &str =
    "refused: path outside the project folder — this client only reads and writes inside the session cwd";

/// `a/b/../c` → `a/c`, **sans toucher au disque** : un `..` ne doit pas
/// pouvoir sortir du projet en s'appuyant sur ce qui existe.
pub fn normalize(path: &Path) -> PathBuf {
    let mut parts = path.components().peekable();
    let mut out = match parts.peek() {
        Some(Component::Prefix(_)) => {
            let c = parts.next().expect("peeked");
            PathBuf::from(c.as_os_str())
        }
        _ => PathBuf::new(),
    };
    for c in parts {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Le chemin demandé, **s'il tombe dans `root`**.
///
/// Deux passes : le `..` est résolu à la lettre avant tout accès au disque,
/// puis le plus profond des ancêtres existants est résolu pour de bon, afin
/// qu'un lien symbolique posé dans le projet ne serve pas de tunnel vers le
/// dehors. `None` plutôt qu'un chemin corrigé : un client qui écrit ailleurs
/// que là où on lui a dit est pire qu'un client qui refuse.
pub fn within(root: &str, raw: &str) -> Option<PathBuf> {
    if raw.is_empty() {
        return None;
    }
    let root = Path::new(root);
    let asked = Path::new(raw);
    let full = normalize(&if asked.is_absolute() {
        asked.to_path_buf()
    } else {
        root.join(asked)
    });

    let real_root = root.canonicalize().ok()?;
    let mut probe = full.as_path();
    let anchor = loop {
        match probe.canonicalize() {
            Ok(c) => break c,
            // Le fichier n'existe pas encore — le cas normal d'une écriture.
            Err(_) => probe = probe.parent()?,
        }
    };
    anchor.starts_with(&real_root).then_some(full)
}
