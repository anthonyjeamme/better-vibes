//! Le `PATH` qu'une application graphique n'hérite pas.
//!
//! Une application lancée depuis le Finder — ou depuis le Dock, ou par
//! Spotlight — reçoit de `launchd` un `PATH` minimal :
//! `/usr/bin:/bin:/usr/sbin:/sbin`. Le `PATH` avec lequel un développeur
//! travaille est construit par `.zshrc`, que personne n'a lu. `node`, `pnpm`,
//! `git` installés par nvm, Homebrew, fnm, volta, asdf ou mise sont donc
//! invisibles — **et seulement au lancement graphique**. La même machine les
//! trouve parfaitement depuis un terminal, ce qui rend le symptôme
//! incompréhensible : « j'ai pnpm, je viens de le taper ».
//!
//! On l'a d'abord corrigé pour Node, dans `agent.rs`. Puis `pnpm: command not
//! found` est tombé au démarrage d'un service. C'était le signal : ce n'est pas
//! un défaut de la recherche de Node, c'est un défaut de **notre
//! environnement**, et il touche tout ce qui lance un processus — les services,
//! git, les déploiements, et celui qu'on écrira le mois prochain.
//!
//! Donc une réparation unique, au tout début, avant que quoi que ce soit ne
//! soit lancé. Ensuite chaque `Command::new` hérite d'un `PATH` qui vaut
//! quelque chose, sans avoir à le savoir.

// Tout ce fichier, imports compris, n'a de corps que hors Windows : là-bas
// `repair` est vide et il n'y a rien à nommer.
#[cfg(not(windows))]
use std::ffi::OsString;
#[cfg(not(windows))]
use std::path::PathBuf;
#[cfg(not(windows))]
use std::process::{Command, Stdio};
#[cfg(not(windows))]
use std::sync::OnceLock;
#[cfg(not(windows))]
use std::time::Duration;

/// Ce que `launchd` donne à une application graphique sur macOS.
///
/// Si **tout** notre `PATH` tient là-dedans, personne ne nous a rien ajouté :
/// on a été lancé par l'interface, et il faut aller chercher le vrai. Sinon on
/// ne touche à rien — un `PATH` déjà garni est celui d'un lancement depuis un
/// terminal, ou celui que quelqu'un a voulu.
#[cfg(not(windows))]
const BARE: &[&str] = &[
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/usr/local/bin",
    "/System/Cryptexes/App/usr/bin",
];

/// Un dossier du `PATH` fourni par le système, pris seul.
///
/// Séparé du découpage exprès : `std::env::split_paths` coupe sur `:` ou sur
/// `;` selon la plateforme, donc une vérification de la règle depuis une autre
/// machine ne peut porter que sur cette moitié-ci. C'est la moitié qui décide.
#[cfg(not(windows))]
fn bare_dir(dir: &std::path::Path) -> bool {
    let d = dir.to_string_lossy();
    let d = d.trim_end_matches('/');
    d.is_empty() || BARE.contains(&d)
}

#[cfg(not(windows))]
fn looks_bare(path: &OsString) -> bool {
    std::env::split_paths(path).all(|d| bare_dir(&d))
}

/// Le `PATH` qu'aurait un shell de connexion.
///
/// On demande au shell plutôt que d'énumérer les dispositions de six
/// gestionnaires de versions : tous fonctionnent en modifiant `PATH` dans un
/// fichier rc, donc une seule question les couvre tous, y compris celui de
/// l'an prochain.
///
/// Interactif (`-i`), parce que c'est là que vivent `nvm` et `fnm` — un shell
/// de connexion seul lit `.zprofile` et s'arrête. Sans stdin, pour qu'un rc qui
/// pose une question reçoive une fin de fichier au lieu de nous pendre. Avec
/// une échéance, parce que la configuration de shell de quelqu'un d'autre n'est
/// pas une chose que l'on croit sur parole.
#[cfg(not(windows))]
pub fn login_path() -> Option<&'static OsString> {
    static ONCE: OnceLock<Option<OsString>> = OnceLock::new();
    ONCE.get_or_init(|| {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let out = Command::new(&shell)
                // Un marqueur : un fichier rc a le droit d'afficher un
                // message d'accueil, une bannière, l'avis d'un gestionnaire de
                // versions. La ligne qu'on veut doit rester trouvable au milieu.
                .args(["-ilc", "printf '__bv_path__%s\\n' \"$PATH\""])
                .stdin(Stdio::null())
                .output()
                .ok();
            let _ = tx.send(out);
        });

        let out = rx.recv_timeout(Duration::from_secs(6)).ok()??;
        let text = String::from_utf8_lossy(&out.stdout);
        let found = text.lines().find_map(|l| l.strip_prefix("__bv_path__"))?;
        let found = found.trim();
        (!found.is_empty()).then(|| OsString::from(found))
    })
    .as_ref()
}

/// Les emplacements fixes, pour le rc qui a échoué.
///
/// Filet de sécurité, pas source principale : on n'y ajoute pas un gestionnaire
/// de versions à chaque fois qu'il en paraît un — c'est précisément ce que la
/// question au shell évite.
#[cfg(not(windows))]
fn known() -> Vec<PathBuf> {
    let mut out = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/opt/local/bin"),
    ];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        out.push(home.join(".local/bin"));
        out.push(home.join(".volta/bin"));
        out.push(home.join(".asdf/shims"));
        out.push(home.join(".local/share/mise/shims"));
        out.push(home.join(".bun/bin"));
        // nvm garde un dossier par version et aucun nom stable : on prend la
        // dernière dans l'ordre alphabétique, assez proche de la plus récente,
        // et de toute façon jamais atteinte si le shell a répondu.
        if let Ok(dir) = std::fs::read_dir(home.join(".nvm/versions/node")) {
            let mut versions: Vec<PathBuf> = dir.flatten().map(|e| e.path()).collect();
            versions.sort();
            out.extend(versions.into_iter().rev().take(1).map(|v| v.join("bin")));
        }
    }
    out.into_iter().filter(|d| d.is_dir()).collect()
}

/// À appeler **une fois, en tout premier**, avant qu'aucun fil ne soit lancé.
///
/// `set_var` n'est sûr que tant que personne d'autre ne lit l'environnement en
/// même temps : au tout début de `run()`, nous sommes seuls.
#[cfg(not(windows))]
pub fn repair() {
    let current = std::env::var_os("PATH").unwrap_or_default();
    if !looks_bare(&current) {
        return;
    }

    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(found) = login_path() {
        dirs.extend(std::env::split_paths(found));
    }
    dirs.extend(known());
    dirs.extend(std::env::split_paths(&current));

    // Un dossier cité deux fois n'est pas faux, juste sale — et un `PATH` se
    // lit à la main quand on cherche pourquoi une commande n'est pas trouvée.
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));

    if let Ok(joined) = std::env::join_paths(dirs) {
        log::info!("[path] réparé : {}", joined.to_string_lossy());
        std::env::set_var("PATH", joined);
    }
}

/// Rien à faire : une application Windows hérite du `PATH` système.
///
/// Il n'y a donc ni shell à interroger, ni `login_path` — la fonction n'existe
/// pas de ce côté-ci, plutôt que d'exister en rendant toujours `None`. Un talon
/// que personne n'appelle est du code mort, et le compilateur le disait.
/// L'appelant unique, dans `agent.rs`, est déjà coupé par `#[cfg]` et n'attendait
/// aucune symétrie.
#[cfg(windows)]
pub fn repair() {}
