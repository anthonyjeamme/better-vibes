//! Reading a project's manifests to find out what can be launched.
//!
//! This used to be a job for an agent: a thirty-line prompt, Sonnet, and a
//! five-minute timeout — to open `package.json` files and list their scripts.
//! Opening a JSON file and reading a key is not reasoning, and the rule is that
//! **what can be done programmatically is done programmatically**. The proof
//! was already in the same module: `services::service_install_plan` derives
//! `pnpm install` from a lock file without asking anybody.
//!
//! What we gain isn't only the tokens. The scan goes from *three minutes and a
//! network call* to *instant and free*, which is what makes it runnable when a
//! project is opened rather than on an explicit click.
//!
//! What we lose is honest and stated: an agent gave every service a sentence of
//! description and got the exotic script names right first time. Here a name we
//! don't recognise falls back to `check` and the human fixes it on promotion —
//! §1, the analysis only proposes.
//!
//! **We never invent a command.** Everything returned here was read in a real
//! file. What is not readable is not returned: no default Django port, no lock
//! we can't justify.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::services::{Kind, Service};

/// How deep to look for manifests.
///
/// A repository holds several subprojects side by side — `apps/web`,
/// `packages/ui`, `services/api` — and stopping at the root missed them all.
/// Four levels covers those layouts; deeper than that we'd be walking build
/// output nobody launches.
const MAX_DEPTH: usize = 4;

/// Folders we never walk into.
///
/// Not an optimisation: a `node_modules` contains thousands of `package.json`
/// files, each with scripts, and every one of them would come back as a
/// proposal.
pub(crate) const SKIP: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "vendor",
    "coverage",
    "__pycache__",
    "venv",
    ".git",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    ".venv",
    ".better-vibes",
];

// ------------------------------------------------------------------ nature

/// Words that say what a script **is**, by the definition in `services::Kind`.
///
/// A name is cut on `:`, `-` and `_`, then read left to right: the first
/// segment we recognise decides. So `build:watch` is a build (you want what it
/// makes) while `dev:api` is a service — the order of the segments carries the
/// intent, not the order of these tables.
///
/// `watch` sits with the services on purpose: `tsc --watch` never ends on its
/// own, and “does it end?” is the only question the mechanics ask.
const SERVICE_WORDS: &[&str] = &[
    "dev", "start", "serve", "server", "preview", "watch", "storybook", "tunnel", "proxy",
    "emulator", "studio",
];

const BUILD_WORDS: &[&str] = &[
    "build", "bundle", "compile", "dist", "pack", "package", "generate", "codegen", "gen",
    "migrate", "seed", "export", "release",
];

const CHECK_WORDS: &[&str] = &[
    "test", "tests", "lint", "typecheck", "tsc", "check", "format", "fmt", "prettier", "eslint",
    "audit", "verify", "e2e", "vitest", "jest", "coverage",
];

/// The nature of a script, or `None` when its name says nothing.
///
/// The caller decides what to do with `None`. For scripts we fall back to
/// `Check`, which is the least harmful mistake: it ends, it waits for no port,
/// and it promises no artefact. Calling an unknown script a `Service` would
/// have the interface wait forever for an address that never comes.
fn kind_of(name: &str) -> Option<Kind> {
    for word in name.split(|c: char| c == ':' || c == '-' || c == '_' || c == '.') {
        let word = word.trim().to_ascii_lowercase();
        if SERVICE_WORDS.contains(&word.as_str()) {
            return Some(Kind::Service);
        }
        if BUILD_WORDS.contains(&word.as_str()) {
            return Some(Kind::Build);
        }
        if CHECK_WORDS.contains(&word.as_str()) {
            return Some(Kind::Check);
        }
    }
    None
}

/// A port **read** in a command, never guessed.
///
/// `--port 3000`, `--port=3000`, `-p 3000`, `PORT=3000`. A framework's default
/// port is not written anywhere, so we don't return one: `services_status`
/// observes the real port in the output, and observing beats assuming.
fn port_in(command: &str) -> Option<u16> {
    let tokens: Vec<&str> = command.split_whitespace().collect();
    for (i, token) in tokens.iter().enumerate() {
        let value = if let Some(v) = token.strip_prefix("--port=") {
            Some(v)
        } else if let Some(v) = token.strip_prefix("PORT=") {
            Some(v)
        } else if *token == "--port" || *token == "-p" {
            tokens.get(i + 1).copied()
        } else {
            None
        };
        // `-p` also means `--project` in some CLIs: only a number convinces us.
        if let Some(port) = value.and_then(|v| v.trim_matches(['"', '\'']).parse::<u16>().ok()) {
            return Some(port);
        }
    }
    None
}

// ------------------------------------------------------------------ naming

/// A kebab-case identifier: short, stable, and derived from what we read.
fn slug(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

/// The launch folder, relative to the project root, with `/` separators.
///
/// Empty for the root — that's the convention `Service::dir` already uses, and
/// the one `service_start` resolves.
fn relative(root: &Path, dir: &Path) -> String {
    dir.strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
        .trim_matches('/')
        .to_string()
}

// -------------------------------------------------------------- collecting

/// Walks the project and returns the manifests, sorted so two scans of an
/// unchanged repository propose the same thing in the same order.
fn manifests(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    walk(root, 0, &mut found);
    found.sort();
    found
}

fn walk(dir: &Path, depth: usize, found: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(kind) = entry.file_type() else { continue };

        if kind.is_dir() {
            // Symlinks are not followed: a link back up the tree would walk in
            // circles until the stack gives out.
            if kind.is_symlink() || SKIP.contains(&name.as_str()) || depth + 1 > MAX_DEPTH {
                continue;
            }
            walk(&path, depth + 1, found);
        } else if is_manifest(&name) {
            found.push(path);
        }
    }
}

fn is_manifest(name: &str) -> bool {
    matches!(
        name,
        "package.json"
            | "Cargo.toml"
            | "Makefile"
            | "makefile"
            | "manage.py"
            | "docker-compose.yml"
            | "docker-compose.yaml"
            | "compose.yml"
            | "compose.yaml"
    )
}

/// The lock files we know how to read, and the manager each one names.
///
/// `bun` twice on purpose: the binary lock came first, the text one after, and a
/// project can carry either.
const LOCKS: &[(&str, &str)] = &[
    ("pnpm-lock.yaml", "pnpm"),
    ("yarn.lock", "yarn"),
    ("bun.lockb", "bun"),
    ("bun.lock", "bun"),
    ("package-lock.json", "npm"),
];

/// The package manager the project was **built with**, read from its lock file.
///
/// Not a preference, and not a guess: the lock names it. In a monorepo the lock
/// sits at the workspace root, so we climb — a `packages/ui` with no lock of its
/// own still belongs to the pnpm workspace above it.
///
/// No lock anywhere is `npm`, and that one *is* a default. It's the one every
/// machine with node on it can run, and the alternative — proposing nothing —
/// leaves a freshly cloned project with no way to install itself.
fn package_manager(root: &Path, dir: &Path) -> &'static str {
    let mut here = dir;
    loop {
        for (file, manager) in LOCKS {
            if here.join(file).is_file() {
                return manager;
            }
        }
        if here == root {
            return "npm";
        }
        match here.parent() {
            Some(parent) => here = parent,
            None => return "npm",
        }
    }
}

/// Installing the dependencies of one folder — the command, where to run it, and
/// what it holds while it runs.
///
/// **One place, two callers, and that is the whole point.** The workshop asks
/// “are they missing?” (`services::service_install_plan`) and the scan asks
/// “what can this project install?”; they are the same answer to two questions,
/// and the day they were two functions one of them read the lock file next to
/// the folder while the other climbed to the workspace.
///
/// The identity is the **folder's**, never the caller's: three services in
/// `app/` share one `node_modules`, and naming the install after whoever asked
/// made three of them — three concurrent installs into one folder, which is the
/// corruption §10 is about. The lock says the same thing to whatever else might
/// come near it.
///
/// `None` when there is nothing to install: no `package.json`, nothing to read,
/// and we don't invent a command for a folder that never asked for one.
pub fn install_of(root: &Path, dir: &Path) -> Option<crate::services::Service> {
    if !dir.join("package.json").is_file() {
        return None;
    }
    let rel = relative(root, dir);
    let owner = if rel.is_empty() {
        "root".to_string()
    } else {
        slug(&rel)
    };

    Some(Service {
        id: format!("install--{owner}"),
        name: format!("Dependencies · {}", if rel.is_empty() { "root" } else { &rel }),
        command: format!("{} install", package_manager(root, dir)),
        port: None,
        description: String::new(),
        kind: Kind::Install,
        locks: vec![format!("node_modules:{owner}")],
        dir: rel,
    })
}

// -------------------------------------------------------------- package.json

#[derive(Deserialize)]
struct Manifest {
    #[serde(default)]
    name: Option<String>,
    /// `BTreeMap` and not `HashMap`: the order of the proposals must not depend
    /// on a hash seed that changes between two runs.
    #[serde(default)]
    scripts: BTreeMap<String, String>,
}

/// npm's lifecycle scripts, which npm runs by itself.
///
/// Proposing `postinstall` as something to launch is noise at best; at worst
/// the human promotes it and runs half an install by hand.
fn is_lifecycle(name: &str, all: &BTreeMap<String, String>) -> bool {
    if matches!(
        name,
        "preinstall" | "install" | "postinstall" | "prepare" | "prepublishOnly" | "prepack"
            | "postpack" | "prepublish" | "postpublish"
    ) {
        return true;
    }
    // `predev`/`postbuild` only exist because `dev`/`build` do.
    for prefix in ["pre", "post"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            if all.contains_key(rest) {
                return true;
            }
        }
    }
    false
}

fn from_package_json(root: &Path, path: &Path, out: &mut Vec<Service>) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(manifest) = serde_json::from_str::<Manifest>(&raw) else {
        return;
    };
    let Some(dir) = path.parent() else { return };

    let rel = relative(root, dir);
    let pm = package_manager(root, dir);
    // The package's own name is what the developer calls it; the folder is the
    // fallback when a workspace package left `name` out.
    let full = manifest
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            dir.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "root".into())
        });
    // **The scope stays in the identifier and leaves the label.** A monorepo
    // has an `@shop/web` next to an `@admin/web`: dropping the scope makes two
    // `web-dev`, and the deduplication would then hand out a `web-dev-2` that
    // says nothing about which one it is. On screen, though, `web · dev` reads
    // better than `@shop/web · dev`.
    let label = full.rsplit('/').next().unwrap_or(&full).to_string();

    for (script, command) in &manifest.scripts {
        if is_lifecycle(script, &manifest.scripts) {
            continue;
        }
        let kind = kind_of(script).unwrap_or(Kind::Check);
        out.push(Service {
            id: if rel.is_empty() {
                slug(script)
            } else {
                slug(&format!("{full}-{script}"))
            },
            name: if rel.is_empty() {
                script.clone()
            } else {
                format!("{label} · {script}")
            },
            dir: rel.clone(),
            command: format!("{pm} run {script}"),
            // Only a service has a port — a build or a check that reported one
            // would be waiting for an address nobody listens on.
            port: if kind == Kind::Service {
                port_in(command)
            } else {
                None
            },
            // The description is the script's real command. We could have
            // written a sentence, but a sentence would be invented and this is
            // read from the file — and it answers the actual question, which is
            // “what does `pnpm run build` do here?”.
            description: command.clone(),
            kind,
            locks: Vec::new(),
        });
    }
}

// --------------------------------------------------------------- Cargo.toml

/// Does this manifest declare a package, and under what name?
///
/// A hand-rolled read of the two lines we need, rather than a TOML crate added
/// for the occasion. A virtual workspace manifest has no `[package]` at all,
/// and `cargo build` at its root still builds every member — so the absence is
/// information, not a failure.
fn cargo_package(raw: &str) -> (bool, Option<String>) {
    let mut in_package = false;
    let mut name = None;
    for line in raw.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_package = line == "[package]";
            continue;
        }
        if in_package && name.is_none() {
            if let Some(value) = line.strip_prefix("name") {
                let value = value.trim_start().strip_prefix('=').unwrap_or("").trim();
                let value = value.trim_matches(['"', '\'']);
                if !value.is_empty() {
                    name = Some(value.to_string());
                }
            }
        }
    }
    (raw.lines().any(|l| l.trim() == "[package]"), name)
}

/// The workspace root this manifest belongs to.
///
/// It matters for the lock and nothing else: cargo takes its lock on the
/// workspace's single `target/`, so two members of the same workspace serialise
/// while two unrelated Rust roots don't.
fn cargo_root(root: &Path, dir: &Path) -> PathBuf {
    let mut here = dir;
    loop {
        let manifest = here.join("Cargo.toml");
        if manifest.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&manifest) {
                if raw.lines().any(|l| l.trim() == "[workspace]") {
                    return here.to_path_buf();
                }
            }
        }
        if here == root {
            return dir.to_path_buf();
        }
        match here.parent() {
            Some(parent) => here = parent,
            None => return dir.to_path_buf(),
        }
    }
}

fn from_cargo(root: &Path, path: &Path, out: &mut Vec<Service>) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Some(dir) = path.parent() else { return };
    let (is_package, name) = cargo_package(&raw);

    let rel = relative(root, dir);
    let prefix = if rel.is_empty() {
        String::new()
    } else {
        format!("{}-", slug(&rel))
    };
    let label = name.unwrap_or_else(|| {
        dir.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "cargo".into())
    });

    // §10, and it is verifiable rather than guessed: cargo holds `target/`.
    // Named after the workspace root so that two members share it and two
    // separate Rust roots don't.
    let lock = format!("target:{}", {
        let owner = relative(root, &cargo_root(root, dir));
        if owner.is_empty() {
            "root".to_string()
        } else {
            slug(&owner)
        }
    });

    // A binary is something that runs; a library isn't. `[[bin]]` or
    // `src/main.rs` — we don't propose `cargo run` on anything else, it would
    // fail every time.
    let runnable = is_package && (dir.join("src/main.rs").is_file() || raw.contains("[[bin]]"));

    let mut add = |suffix: &str, verb: &str, kind: Kind| {
        out.push(Service {
            id: format!("{prefix}cargo-{suffix}"),
            name: format!("{label} · cargo {verb}"),
            dir: rel.clone(),
            command: format!("cargo {verb}"),
            port: None,
            description: String::new(),
            kind,
            locks: vec![lock.clone()],
        });
    };

    if runnable {
        add("run", "run", Kind::Service);
    }
    add("build", "build", Kind::Build);
    add("test", "test", Kind::Check);
}

// ------------------------------------------------------------------ others

/// Compose files: one launch per file, and no port.
///
/// The ports are in there, but a compose file describes several containers with
/// several mappings, and picking one would be a guess. `services_status`
/// observes the port that actually answers.
fn from_compose(root: &Path, path: &Path, out: &mut Vec<Service>) {
    let Some(dir) = path.parent() else { return };
    let rel = relative(root, dir);
    let file = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let prefix = if rel.is_empty() {
        String::new()
    } else {
        format!("{}-", slug(&rel))
    };

    out.push(Service {
        id: format!("{prefix}compose"),
        name: if rel.is_empty() {
            "docker compose".into()
        } else {
            format!("{rel} · docker compose")
        },
        dir: rel,
        command: format!("docker compose -f {file} up"),
        port: None,
        description: String::new(),
        kind: Kind::Service,
        locks: Vec::new(),
    });
}

/// Makefile targets, but **only the ones whose name we understand**.
///
/// A Makefile is full of targets nobody launches by hand — `clean`, `%.o`,
/// intermediate files. Proposing all of them would bury the two that matter, so
/// here the unknown name is dropped rather than defaulted: unlike a
/// `package.json`, its scripts weren't written to be run by a human.
fn from_makefile(root: &Path, path: &Path, out: &mut Vec<Service>) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Some(dir) = path.parent() else { return };
    let rel = relative(root, dir);
    let prefix = if rel.is_empty() {
        String::new()
    } else {
        format!("{}-", slug(&rel))
    };

    let mut seen = HashSet::new();
    for line in raw.lines() {
        // A recipe is indented; a variable has its `=` before any `:`.
        if line.starts_with(char::is_whitespace) || line.starts_with('#') {
            continue;
        }
        let Some((target, _)) = line.split_once(':') else {
            continue;
        };
        let target = target.trim();
        if target.is_empty()
            || target.starts_with('.')
            || target.contains(['=', '%', '$', ' ', '/'])
            || !seen.insert(target.to_string())
        {
            continue;
        }
        let Some(kind) = kind_of(target) else { continue };
        out.push(Service {
            id: format!("{prefix}make-{}", slug(target)),
            name: format!("make {target}"),
            dir: rel.clone(),
            command: format!("make {target}"),
            port: None,
            description: String::new(),
            kind,
            locks: Vec::new(),
        });
    }
}

/// Django's `manage.py`, the one Python entry point that says its own name.
///
/// The rest of the Python world declares what it runs in ways we can't read
/// without guessing — a `pyproject.toml` says how to build a package, not how
/// to start it. So we stop here rather than invent, and the human declares by
/// hand what we couldn't read.
fn from_django(root: &Path, path: &Path, out: &mut Vec<Service>) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    if !raw.contains("django") {
        return;
    }
    let Some(dir) = path.parent() else { return };
    let rel = relative(root, dir);
    let prefix = if rel.is_empty() {
        String::new()
    } else {
        format!("{}-", slug(&rel))
    };

    out.push(Service {
        id: format!("{prefix}django"),
        name: "manage.py runserver".into(),
        dir: rel,
        // No port: Django's default is 8000, but it is written nowhere in this
        // project and we only return what we read.
        command: "python manage.py runserver".into(),
        port: None,
        description: String::new(),
        kind: Kind::Service,
        locks: Vec::new(),
    });
}

// ------------------------------------------------------------------- finish

/// Two services declaring the same port cannot both run: that's a real,
/// verifiable conflict, so it earns a lock. One service alone on its port needs
/// nothing — the supervisor already refuses to start the same identifier twice.
fn port_locks(services: &mut [Service]) {
    let mut count: HashMap<u16, usize> = HashMap::new();
    for service in services.iter() {
        if let Some(port) = service.port {
            *count.entry(port).or_default() += 1;
        }
    }
    for service in services.iter_mut() {
        if let Some(port) = service.port {
            if count.get(&port).copied().unwrap_or(0) > 1 {
                service.locks.push(format!("port:{port}"));
            }
        }
    }
}

/// Identifiers are the key everything else hangs on — logs, locks, the running
/// map. Two `build` in two subprojects would be the same service as far as the
/// supervisor is concerned.
fn unique_ids(services: &mut [Service]) {
    let mut seen: HashSet<String> = HashSet::new();
    for service in services.iter_mut() {
        if service.id.is_empty() {
            service.id = "service".into();
        }
        if seen.insert(service.id.clone()) {
            continue;
        }
        let base = service.id.clone();
        let mut n = 2;
        while !seen.insert(format!("{base}-{n}")) {
            n += 1;
        }
        service.id = format!("{base}-{n}");
    }
}

/// Everything this project can launch, read from its files.
///
/// Proposes, decides nothing: the list goes back to the interface and the human
/// promotes what they keep (§1).
/// Ce que le projet sait lancer, relatif à sa racine. Dans un conteneur, on ne
/// lit que le dépôt : chaque worktree reproposerait les mêmes services.
pub fn project(root: &Path) -> Vec<Service> {
    let at = crate::layout::Layout::of(root);
    let mut out = scan(&at.repo_dir());
    if at.split() {
        for s in &mut out {
            s.dir = format!("{}/{}", at.repo, s.dir).trim_end_matches('/').to_string();
        }
    }
    out
}

pub fn scan(root: &Path) -> Vec<Service> {
    /* Les installations en tête, et ce n'est pas de la hiérarchie : c'est
       l'ordre dans lequel on s'en sert. Un dépôt qu'on vient de cloner n'a
       aucun `node_modules`, et la première chose qu'on y cherche est de quoi
       le préparer — la trouver en douzième position, entre deux scripts de
       vérification, c'est la chercher. */
    let mut installs = Vec::new();
    let mut out = Vec::new();

    for path in manifests(root) {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        match name.as_str() {
            "package.json" => {
                // Un dossier qui a des dépendances a de quoi les installer, et
                // ça se lit dans les mêmes fichiers que ses scripts. Un par
                // dossier : c'est là que `node_modules` atterrit.
                if let Some(plan) = path.parent().and_then(|dir| install_of(root, dir)) {
                    installs.push(plan);
                }
                from_package_json(root, &path, &mut out)
            }
            "Cargo.toml" => from_cargo(root, &path, &mut out),
            "Makefile" | "makefile" => from_makefile(root, &path, &mut out),
            "manage.py" => from_django(root, &path, &mut out),
            _ => from_compose(root, &path, &mut out),
        }
    }

    installs.append(&mut out);
    let mut out = installs;
    unique_ids(&mut out);
    port_locks(&mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_nom_du_script_dit_sa_nature() {
        assert_eq!(kind_of("dev"), Some(Kind::Service));
        assert_eq!(kind_of("start:api"), Some(Kind::Service));
        // `tsc --watch` never ends: it runs, so it's a service.
        assert_eq!(kind_of("watch"), Some(Kind::Service));
        assert_eq!(kind_of("build"), Some(Kind::Build));
        // The first recognised segment decides: this one is run for what it
        // makes, watching is only how.
        assert_eq!(kind_of("build:watch"), Some(Kind::Build));
        assert_eq!(kind_of("typecheck"), Some(Kind::Check));
        // Silence is an answer too — the caller falls back rather than guess.
        assert_eq!(kind_of("art"), None);
        assert_eq!(kind_of("vendor"), None);
    }

    #[test]
    fn le_port_se_lit_ou_il_est_ecrit() {
        assert_eq!(port_in("vite --port 1431"), Some(1431));
        assert_eq!(port_in("next dev --port=3000"), Some(3000));
        assert_eq!(port_in("PORT=8080 node server.js"), Some(8080));
        // No port written down is `None`, never a framework default.
        assert_eq!(port_in("vite"), None);
        // `-p` means `--project` often enough that only a number convinces us.
        assert_eq!(port_in("tsc -p tsconfig.json"), None);
    }

    #[test]
    fn les_scripts_de_cycle_de_vie_ne_sont_pas_proposes() {
        let mut scripts = BTreeMap::new();
        scripts.insert("build".to_string(), "vite build".to_string());
        scripts.insert("prebuild".to_string(), "rimraf dist".to_string());
        scripts.insert("postinstall".to_string(), "husky".to_string());
        scripts.insert("preview".to_string(), "vite preview".to_string());

        assert!(is_lifecycle("prebuild", &scripts));
        assert!(is_lifecycle("postinstall", &scripts));
        assert!(!is_lifecycle("build", &scripts));
        // `preview` starts with `pre`, but `view` is not a script here: it is a
        // real command and it must survive.
        assert!(!is_lifecycle("preview", &scripts));
    }

    #[test]
    fn un_manifeste_cargo_dit_son_paquet() {
        let raw = "[package]\nname = \"better-vibes\"\nversion = \"0.4.24\"\n\n[dependencies]\nname = \"not-this-one\"\n";
        let (is_package, name) = cargo_package(raw);
        assert!(is_package);
        assert_eq!(name.as_deref(), Some("better-vibes"));

        // A virtual workspace declares no package, and that is information: no
        // `cargo run`, but `cargo build` at its root still builds the members.
        let (is_package, name) = cargo_package("[workspace]\nmembers = [\"a\"]\n");
        assert!(!is_package);
        assert_eq!(name, None);
    }

    #[test]
    fn deux_services_sur_le_meme_port_se_serialisent() {
        let service = |id: &str, port: Option<u16>| Service {
            id: id.into(),
            name: id.into(),
            dir: String::new(),
            command: "x".into(),
            port,
            description: String::new(),
            kind: Kind::Service,
            locks: Vec::new(),
        };
        let mut services = vec![
            service("a", Some(3000)),
            service("b", Some(3000)),
            service("c", Some(4000)),
        ];
        port_locks(&mut services);

        assert_eq!(services[0].locks, vec!["port:3000".to_string()]);
        assert_eq!(services[1].locks, vec!["port:3000".to_string()]);
        // Alone on its port, `c` conflicts with nobody: an invented lock
        // serialises work that could have run in parallel.
        assert!(services[2].locks.is_empty());
    }

    /// A small repository on disk, because the walk is half the job: what it
    /// refuses to enter matters as much as what it reads.
    /// `tag` parce que les tests d'un même binaire tournent **en parallèle** :
    /// deux dépôts au même chemin, l'un effaçant l'autre en plein balayage, et
    /// l'échec ne se voit qu'un jour sur trois.
    fn fixture(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("bv-scan-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);

        let write = |path: PathBuf, body: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, body).unwrap();
        };

        write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        write(
            root.join("package.json"),
            r#"{"name":"shop","scripts":{"dev":"vite --port 1431","build":"vite build","art":"node art.mjs"}}"#,
        );
        // A subproject: nested, with no lock of its own.
        write(
            root.join("apps/web/package.json"),
            r#"{"name":"@shop/web","scripts":{"dev":"next dev --port 3000"}}"#,
        );
        write(
            root.join("src-tauri/Cargo.toml"),
            "[package]\nname = \"shop-desktop\"\n",
        );
        write(root.join("src-tauri/src/main.rs"), "fn main() {}\n");
        // What must never come back: a dependency's own scripts.
        write(
            root.join("node_modules/vite/package.json"),
            r#"{"name":"vite","scripts":{"dev":"nope"}}"#,
        );
        root
    }

    #[test]
    fn un_depot_rend_ce_qui_est_ecrit_dans_ses_fichiers() {
        let root = fixture("scripts");
        let found = scan(&root);
        let by_id = |id: &str| found.iter().find(|s| s.id == id);

        // The root scripts, launched with the manager the project was built
        // with — read from the lock, not chosen.
        let dev = by_id("dev").expect("le script racine `dev`");
        assert_eq!(dev.command, "pnpm run dev");
        assert_eq!(dev.dir, "");
        assert_eq!(dev.kind, Kind::Service);
        assert_eq!(dev.port, Some(1431));

        // A build keeps no port, even if one were written in its command.
        let build = by_id("build").expect("le script racine `build`");
        assert_eq!(build.kind, Kind::Build);
        assert_eq!(build.port, None);

        // A name that says nothing still comes back: an omission is invisible
        // to the human, a wrong nature costs one correction.
        assert_eq!(by_id("art").expect("`art`").kind, Kind::Check);

        // The nested subproject, launched from its own folder, and inheriting
        // the workspace's manager.
        let web = by_id("shop-web-dev").expect("le `dev` de apps/web");
        assert_eq!(web.dir, "apps/web");
        assert_eq!(web.command, "pnpm run dev");
        assert_eq!(web.port, Some(3000));

        // Rust: `run` only because there is a `main.rs`, and the lock on
        // `target/` because cargo really takes it.
        let run = by_id("src-tauri-cargo-run").expect("`cargo run`");
        assert_eq!(run.dir, "src-tauri");
        assert_eq!(run.kind, Kind::Service);
        assert_eq!(run.locks, vec!["target:src-tauri".to_string()]);
        assert_eq!(
            by_id("src-tauri-cargo-test").expect("`cargo test`").kind,
            Kind::Check
        );

        // A dependency's scripts are not this project's scripts.
        assert!(
            found.iter().all(|s| !s.dir.contains("node_modules")),
            "{:?}",
            found.iter().map(|s| &s.dir).collect::<Vec<_>>()
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn chaque_dossier_a_paquets_sait_s_installer() {
        let root = fixture("installs");
        let found = scan(&root);
        let by_id = |id: &str| found.iter().find(|s| s.id == id);

        let at_root = by_id("install--root").expect("l'installation de la racine");
        assert_eq!(at_root.command, "pnpm install");
        assert_eq!(at_root.kind, Kind::Install);
        assert_eq!(at_root.dir, "");
        // Le verrou porte le dossier : c'est lui qui ne supporte pas deux
        // installations à la fois, pas le service qui l'a demandé.
        assert_eq!(at_root.locks, vec!["node_modules:root".to_string()]);

        // Le sous-projet n'a pas de lock à lui et hérite de celui du dessus :
        // `npm install` dans un espace de travail pnpm, c'est un `node_modules`
        // à jeter.
        let web = by_id("install--apps-web").expect("l'installation de apps/web");
        assert_eq!(web.command, "pnpm install");
        assert_eq!(web.dir, "apps/web");

        // Rien à installer là où il n'y a pas de `package.json` — on ne propose
        // pas une commande qu'aucun fichier ne justifie.
        assert!(install_of(&root, &root.join("src-tauri")).is_none());
        // Et rien qui vienne d'une dépendance : le balayage n'y entre pas.
        assert!(by_id("install--node-modules-vite").is_none());

        // Ce qu'on prépare se lit avant ce qu'on lance.
        assert_eq!(found[0].kind, Kind::Install);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn un_identifiant_ne_vaut_que_pour_un_service() {
        let service = |id: &str| Service {
            id: id.into(),
            name: id.into(),
            dir: String::new(),
            command: "x".into(),
            port: None,
            description: String::new(),
            kind: Kind::Build,
            locks: Vec::new(),
        };
        let mut services = vec![service("build"), service("build"), service("build")];
        unique_ids(&mut services);

        assert_eq!(services[0].id, "build");
        assert_eq!(services[1].id, "build-2");
        assert_eq!(services[2].id, "build-3");
    }
}
