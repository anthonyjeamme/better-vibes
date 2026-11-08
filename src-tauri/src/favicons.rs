//! L'icône d'un site, devant son nom dans le panneau Liens.
//!
//! **Cherchée ici, pas par la page.** La politique de contenu de l'interface
//! n'ouvre les images qu'à `data:` et à nos propres fichiers : c'est ce module
//! qui va sur le réseau, et il rend une `data:` URL. Pas de service tiers
//! (Google, DuckDuckGo) : chaque adresse du projet partirait chez lui.
//!
//! **Gardée sur la machine, hors du dépôt**, dans le dossier de cache de
//! l'application, une icône par origine (`https://supabase.com`, pas chaque
//! page du site). Une icône n'est pas du travail : elle n'a rien à faire dans
//! `git status`.
//!
//! **Un échec ne s'enregistre pas.** Un service local arrêté, un réseau coupé :
//! on rend `None`, l'interface garde l'initiale, et la prochaine ouverture du
//! panneau retente. Retenir l'absence figerait une initiale pour toujours sur
//! un lien qui répondra demain.

use std::io::Read;
use std::path::PathBuf;
use std::time::Duration;

use tauri::Manager;
use ureq::ResponseExt;

/// Une page d'accueil lourde porte ses `<link>` dans le `<head>` : inutile de
/// lire le reste.
const HTML_MAX: u64 = 512 * 1024;
/// Une icône plus lourde que ça n'est pas une icône.
const ICON_MAX: u64 = 256 * 1024;

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(8)))
        .http_status_as_error(false)
        .build()
        .into()
}

/// `https://supabase.com/dashboard/project/x` → `https://supabase.com`.
fn origin(url: &str) -> Option<&str> {
    let after = url.find("://")? + 3;
    let end = url[after..].find(['/', '?', '#']).map_or(url.len(), |i| after + i);
    (end > after).then(|| &url[..end])
}

/// Le dossier courant d'une adresse, pour résoudre un chemin relatif.
fn base_dir(url: &str) -> &str {
    let url = url.split(['?', '#']).next().unwrap_or(url);
    let Some(o) = origin(url) else { return url };
    match url[o.len()..].rfind('/') {
        Some(i) => &url[..o.len() + i + 1],
        None => o,
    }
}

/// Le `href` d'une balise, tel qu'écrit, relatif à la page `page`.
fn resolve(page: &str, href: &str) -> Option<String> {
    let href = href.trim();
    if href.starts_with("http://") || href.starts_with("https://") || href.starts_with("data:") {
        return Some(href.to_string());
    }
    if let Some(rest) = href.strip_prefix("//") {
        let scheme = page.split("://").next()?;
        return Some(format!("{scheme}://{rest}"));
    }
    if href.starts_with('/') {
        return Some(format!("{}{href}", origin(page)?));
    }
    Some(format!("{}{href}", base_dir(page)))
}

/// La valeur d'un attribut dans une balise, guillemets doubles, simples ou
/// absents.
fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(name) {
        let at = from + i;
        from = at + name.len();
        // `rel` ne doit pas se lire dans `data-rel` ni dans `prefetch-rel`.
        let before = lower[..at].chars().last();
        if !matches!(before, Some(c) if c.is_whitespace()) {
            continue;
        }
        let rest = lower[from..].trim_start();
        let Some(rest) = rest.strip_prefix('=') else { continue };
        let rest = rest.trim_start();
        let start = tag.len() - rest.len();
        return match rest.chars().next()? {
            q @ ('"' | '\'') => {
                let end = tag[start + 1..].find(q)?;
                Some(&tag[start + 1..start + 1 + end])
            }
            _ => {
                let end = rest.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(rest.len());
                Some(&tag[start..start + end])
            }
        };
    }
    None
}

/// Les icônes que la page déclare, la meilleure d'abord : `icon` et
/// `shortcut icon` avant `apple-touch-icon`, qui est souvent un carré plein
/// pensé pour un écran d'accueil de téléphone.
fn declared(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let mut found: Vec<(u8, String)> = Vec::new();
    let mut from = 0;
    while let Some(i) = lower[from..].find("<link") {
        let start = from + i;
        let end = lower[start..].find('>').map_or(lower.len(), |j| start + j);
        from = end;
        let tag = &html[start..end];
        let (Some(rel), Some(href)) = (attr(tag, "rel"), attr(tag, "href")) else {
            continue;
        };
        let rel = rel.to_ascii_lowercase();
        let words: Vec<&str> = rel.split_whitespace().collect();
        let rank = if words.contains(&"icon") {
            0
        } else if words.iter().any(|w| w.starts_with("apple-touch-icon")) {
            1
        } else {
            continue;
        };
        found.push((rank, href.to_string()));
    }
    found.sort_by_key(|(r, _)| *r);
    found.into_iter().map(|(_, h)| h).collect()
}

/// L'image derrière une adresse, en `data:` URL, si c'en est bien une.
fn fetch_image(agent: &ureq::Agent, url: &str) -> Option<String> {
    if url.starts_with("data:image/") {
        return Some(url.to_string());
    }
    let resp = agent.get(url).call().ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let declared = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
        .unwrap_or_default();
    let mut bytes = Vec::new();
    resp.into_body()
        .into_reader()
        .take(ICON_MAX + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() as u64 > ICON_MAX {
        return None;
    }
    // Un serveur qui rend sa page 404 avec un statut 200 rend du HTML : on se
    // fie au contenu avant l'en-tête.
    let mime = sniff(&bytes).or_else(|| declared.starts_with("image/").then_some(declared.as_str()))?;
    Some(format!("data:{mime};base64,{}", crate::captures::base64(&bytes)))
}

fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if b.starts_with(&[0, 0, 1, 0]) {
        Some("image/x-icon")
    } else if b.starts_with(b"GIF8") {
        Some("image/gif")
    } else if b.starts_with(&[0xFF, 0xD8]) {
        Some("image/jpeg")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        let head = String::from_utf8_lossy(&b[..b.len().min(512)]).to_ascii_lowercase();
        head.contains("<svg").then_some("image/svg+xml")
    }
}

/// La page du lien d'abord — c'est elle qui sait quelle icône est la sienne —
/// puis `/favicon.ico` à la racine, l'emplacement par défaut.
fn find(url: &str) -> Option<String> {
    let agent = http();
    let origin = origin(url)?.to_string();

    if let Ok(resp) = agent.get(url).call() {
        // Après redirection : `vercel.com` peut finir sur `vercel.com/login`,
        // et c'est relativement à celle-là que les `href` sont écrits.
        let page = resp.get_uri().to_string();
        let mut html = Vec::new();
        if resp
            .into_body()
            .into_reader()
            .take(HTML_MAX)
            .read_to_end(&mut html)
            .is_ok()
        {
            let html = String::from_utf8_lossy(&html);
            for href in declared(&html) {
                if let Some(img) = resolve(&page, &href).and_then(|u| fetch_image(&agent, &u)) {
                    return Some(img);
                }
            }
        }
    }
    fetch_image(&agent, &format!("{origin}/favicon.ico"))
}

fn cache_file(app: &tauri::AppHandle, origin: &str) -> Option<PathBuf> {
    let dir = app.path().app_cache_dir().ok()?.join("favicons");
    std::fs::create_dir_all(&dir).ok()?;
    let name: String = origin
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    Some(dir.join(format!("{name}.txt")))
}

/// L'icône du site d'une adresse, prête à afficher. `None` quand on n'en a pas
/// trouvé — l'interface dessine alors l'initiale.
///
/// `refresh` passe outre le cache : le site a changé d'icône, ou on a gardé
/// celle d'une page de connexion. Si la nouvelle recherche échoue, l'ancienne
/// icône reste — un réseau coupé ne doit pas effacer ce qui marchait.
#[tauri::command]
pub async fn link_favicon(
    app: tauri::AppHandle,
    url: String,
    refresh: Option<bool>,
) -> Option<String> {
    let refresh = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let file = cache_file(&app, origin(&url)?);
        let cached = file.as_ref().and_then(|f| std::fs::read_to_string(f).ok());
        if !refresh && cached.is_some() {
            return cached;
        }
        let Some(img) = find(&url) else { return cached };
        if let Some(f) = file {
            let _ = std::fs::write(f, &img);
        }
        Some(img)
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origine_et_dossier() {
        assert_eq!(origin("https://supabase.com/dashboard/x"), Some("https://supabase.com"));
        assert_eq!(origin("http://localhost:3000"), Some("http://localhost:3000"));
        assert_eq!(origin("http://localhost:3000?a=1"), Some("http://localhost:3000"));
        assert_eq!(origin("pas une adresse"), None);
        assert_eq!(base_dir("https://a.com/b/c.html?x"), "https://a.com/b/");
        assert_eq!(base_dir("https://a.com"), "https://a.com");
    }

    #[test]
    fn un_href_se_resout_par_rapport_a_la_page() {
        let page = "https://a.com/app/login";
        assert_eq!(resolve(page, "/f.ico").unwrap(), "https://a.com/f.ico");
        assert_eq!(resolve(page, "f.png").unwrap(), "https://a.com/app/f.png");
        assert_eq!(resolve(page, "//cdn.b.com/i.svg").unwrap(), "https://cdn.b.com/i.svg");
        assert_eq!(resolve(page, "https://c.com/i.png").unwrap(), "https://c.com/i.png");
    }

    #[test]
    fn les_icones_declarees_la_meilleure_dabord() {
        let html = r#"<head>
            <link rel="stylesheet" href="/s.css">
            <link rel="apple-touch-icon" href="/apple.png">
            <LINK data-rel="icon" href="/faux.png">
            <link href='/fav.svg' rel='icon' type='image/svg+xml'>
            <link rel=preload href=/x.woff2>
        </head>"#;
        assert_eq!(declared(html), vec!["/fav.svg", "/apple.png"]);
    }

    #[test]
    fn le_contenu_prime_sur_len_tete() {
        assert_eq!(sniff(b"\x89PNG\r\n"), Some("image/png"));
        assert_eq!(sniff(b"<?xml version='1.0'?><svg xmlns=''>"), Some("image/svg+xml"));
        assert_eq!(sniff(b"<!doctype html><html>"), None);
    }
}
