//! Le coffre : les comptes avec lesquels se connecter à un site du projet.
//!
//! Deux moitiés, rangées à deux endroits :
//!
//! - **l'identifiant et le mot de passe** dans le magasin du système
//!   (Gestionnaire d'identification de Windows, chiffré par la session), par le
//!   même chemin que les clés (`secrets.rs`) ;
//! - **le reste** — nom, adresse, consigne — dans `vault.json`, dans les
//!   réglages de l'application. Pas dans le dépôt : un compte est à une
//!   personne et à sa machine.
//!
//! **Aucune commande ne rend un secret**, ni à l'écran ni à un agent. Seul
//! `browser::sign_in` les lit, pour les taper dans la page.
//!
//! **Un compte ne se tape que sur son site.** `fits` compare l'origine de la
//! page à celle du compte : sans ça, une page quelconque avec un champ « mot de
//! passe » suffirait à se le faire donner.
//!
//! Ce que ça ne protège pas : un programme lancé par la même personne sur la
//! même machine peut interroger le magasin du système. Le coffre évite qu'un
//! secret passe par une conversation ; il n'enferme pas un agent hostile qui a
//! un shell.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Url};

use crate::held::held;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Entry {
    pub id: String,
    /// Ce que l'agent dit pour le désigner : « admin préprod ».
    pub name: String,
    /// La page où se trouve le formulaire de connexion.
    pub url: String,
    /// La consigne de l'humain, rappelée à l'agent à chaque usage.
    pub note: String,
}

#[derive(Serialize, Deserialize)]
pub struct Secret {
    pub login: String,
    pub password: String,
}

type All = BTreeMap<String, Vec<Entry>>;

/// Un seul écrivain à la fois : chaque écriture relit tout le fichier.
static LOCK: Mutex<()> = Mutex::new(());

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(&dir);
    Ok(dir.join("vault.json"))
}

fn load(app: &AppHandle) -> Result<All, String> {
    match std::fs::read_to_string(path(app)?) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("vault.json illisible : {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(All::new()),
        Err(e) => Err(format!("vault.json illisible : {e}")),
    }
}

fn save(app: &AppHandle, all: &All) -> Result<(), String> {
    let body = serde_json::to_string_pretty(all).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&path(app)?, body).map_err(|e| format!("écriture impossible : {e}"))
}

pub fn list(app: &AppHandle, project_id: &str) -> Vec<Entry> {
    load(app).unwrap_or_default().remove(project_id).unwrap_or_default()
}

fn same_name(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

pub fn find(app: &AppHandle, project_id: &str, name: &str) -> Result<Entry, String> {
    let all = list(app, project_id);
    if let Some(e) = all.iter().find(|e| same_name(&e.name, name)) {
        return Ok(e.clone());
    }
    let names: Vec<String> = all.iter().map(|e| format!("« {} »", e.name)).collect();
    Err(if names.is_empty() {
        "le coffre de ce projet est vide : l'humain y ajoute un compte dans Réglages du projet > Aperçu".into()
    } else {
        format!("aucun compte « {name} » dans le coffre. Il contient : {}", names.join(", "))
    })
}

fn slot(id: &str) -> String {
    format!("vault:{id}")
}

pub fn secret(project_id: &str, id: &str) -> Result<Secret, String> {
    let raw = crate::secrets::read(project_id, &slot(id))
        .map_err(|_| "ce compte n'a plus de mot de passe dans le magasin de Windows : ressaisis-le".to_string())?;
    serde_json::from_str(&raw).map_err(|_| "compte illisible : ressaisis-le".into())
}

fn loopback(u: &Url) -> bool {
    matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

/// Ce compte a-t-il sa place sur cette page ? Même origine — sauf sur ce poste,
/// où le port ne dit rien du site : un worktree sert le même sur un autre.
pub fn fits(entry_url: &str, page: &str) -> bool {
    let (Ok(a), Ok(b)) = (Url::parse(entry_url), Url::parse(page)) else {
        return false;
    };
    (loopback(&a) && loopback(&b)) || (a.origin().is_tuple() && a.origin() == b.origin())
}

/// Les consignes de l'humain qui valent sur cette page, prêtes à être lues.
///
/// Rappelées sur la page et pas seulement à la connexion : la session survit
/// d'un jour à l'autre, et l'agent qui la trouve ouverte n'aura jamais appelé
/// `browser_login`.
pub fn reminder(entries: &[Entry], page: &str) -> Option<String> {
    let lines: Vec<String> = entries
        .iter()
        .filter(|e| !e.note.trim().is_empty() && fits(&e.url, page))
        .map(|e| format!("- « {} » : {}", e.name, e.note.trim()))
        .collect();
    (!lines.is_empty()).then(|| {
        format!(
            "CONSIGNE DE L'HUMAIN pour ce site, à respecter (selon le compte connecté) :\n{}",
            lines.join("\n")
        )
    })
}

/// Le même texte, tel qu'un formulaire l'écrit dans une adresse.
fn in_address(s: &str) -> String {
    let mut u = Url::parse("http://a/").expect("adresse fixe");
    u.query_pairs_mut().append_key_only(s);
    u.query().unwrap_or_default().to_string()
}

/// Remplace dans `text` tout ce que le coffre tient secret.
pub fn redact(text: &str, secrets: &[Secret]) -> String {
    let mut out = text.to_string();
    for s in secrets {
        if s.password.chars().count() >= 4 {
            out = out.replace(&s.password, "[mot de passe du coffre]");
            out = out.replace(&in_address(&s.password), "[mot de passe du coffre]");
        }
        // Un identifiant court est un mot ordinaire (« admin ») : le masquer
        // partout rendrait la page illisible sans rien cacher.
        if s.login.chars().count() >= 6 {
            out = out.replace(&s.login, "[identifiant du coffre]");
        }
    }
    out
}

// ------------------------------------------------- les comptes refusés

/// Les fiches qu'un site a refusées, dans un fichier à part : le client et le
/// service l'écrivent tous les deux.
///
/// **Un refus se retient.** Une session qui se rouvre toute seule retaperait un
/// mot de passe périmé à chaque page, jusqu'à bloquer le compte. On ne réessaie
/// que si l'humain réenregistre le compte ou l'identité, ou si une connexion
/// demandée aboutit.
fn refused_path(app: &AppHandle) -> Option<PathBuf> {
    Some(path(app).ok()?.with_file_name("vault-refused.json"))
}

fn refused(app: &AppHandle) -> Vec<String> {
    refused_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn paused(app: &AppHandle, id: &str) -> bool {
    !id.is_empty() && refused(app).iter().any(|r| r == id)
}

fn set_paused(app: &AppHandle, id: &str, on: bool) {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = held(&ONE);
    let mut all = refused(app);
    if all.iter().any(|r| r == id) == on {
        return;
    }
    all.retain(|r| r != id);
    if on {
        all.push(id.to_string());
    }
    if let (Some(p), Ok(body)) = (refused_path(app), serde_json::to_string(&all)) {
        if let Err(e) = crate::fsx::write_atomic(p, body) {
            log::warn!("[coffre] refus non retenu : {e}");
        }
    }
}

pub fn pause(app: &AppHandle, id: &str) {
    set_paused(app, id, true);
}

pub fn resume(app: &AppHandle, id: &str) {
    set_paused(app, id, false);
}

pub fn secrets_of(app: &AppHandle, project_id: &str) -> Vec<Secret> {
    list(app, project_id)
        .iter()
        .filter_map(|e| secret(project_id, &e.id).ok())
        .collect()
}

// ------------------------------------------------------------- les commandes

#[tauri::command(async)]
pub fn vault_list(app: AppHandle, project_id: String) -> Result<Vec<Entry>, String> {
    Ok(load(&app)?.remove(&project_id).unwrap_or_default())
}

/// Ajoute (`entry.id` vide) ou modifie un compte. `login` et `password` vides :
/// on garde ceux d'avant, que l'écran ne peut pas remontrer.
#[tauri::command(async)]
pub fn vault_save(
    app: AppHandle,
    project_id: String,
    entry: Entry,
    login: String,
    password: String,
) -> Result<Vec<Entry>, String> {
    let _held = held(&LOCK);
    let mut all = load(&app)?;
    let list = all.entry(project_id.clone()).or_default();

    let mut entry = Entry {
        name: entry.name.trim().to_string(),
        url: entry.url.trim().to_string(),
        note: entry.note.trim().to_string(),
        ..entry
    };
    if entry.name.is_empty() {
        return Err("il faut un nom".into());
    }
    match Url::parse(&entry.url) {
        Ok(u) if matches!(u.scheme(), "http" | "https") && u.host_str().is_some() => {}
        _ => return Err("il faut l'adresse entière de la page de connexion (https://…)".into()),
    }
    if list.iter().any(|e| e.id != entry.id && same_name(&e.name, &entry.name)) {
        return Err(format!("« {} » existe déjà", entry.name));
    }

    let known = list.iter().position(|e| e.id == entry.id && !entry.id.is_empty());
    let before = match known {
        // Un secret suit son site : garder l'ancien en changeant d'adresse, ce
        // serait le taper ailleurs que là où on l'avait confié.
        Some(i) if password.is_empty() && !fits(&list[i].url, &entry.url) => {
            return Err("l'adresse change de site : ressaisis le mot de passe".into())
        }
        Some(i) if login.trim().is_empty() || password.is_empty() => Some(secret(&project_id, &list[i].id)?),
        _ => None,
    };
    let new = Secret {
        login: match (&before, login.trim()) {
            (Some(b), "") => b.login.clone(),
            (_, l) => l.to_string(),
        },
        password: match before {
            Some(b) if password.is_empty() => b.password,
            _ => password,
        },
    };
    if new.login.is_empty() || new.password.is_empty() {
        return Err("il faut un identifiant et un mot de passe".into());
    }
    if known.is_none() {
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        entry.id = bytes.iter().map(|b| format!("{b:02x}")).collect();
    }
    crate::secrets::write(
        &project_id,
        &slot(&entry.id),
        &serde_json::to_string(&new).map_err(|e| e.to_string())?,
    )?;
    resume(&app, &entry.id);
    match known {
        Some(i) => list[i] = entry,
        None => list.push(entry),
    }
    let out = list.clone();
    save(&app, &all)?;
    Ok(out)
}

#[tauri::command(async)]
pub fn vault_delete(app: AppHandle, project_id: String, id: String) -> Result<Vec<Entry>, String> {
    let _held = held(&LOCK);
    let mut all = load(&app)?;
    let list = all.entry(project_id.clone()).or_default();
    if !list.iter().any(|e| e.id == id) {
        return Ok(list.clone());
    }
    // Le secret d'abord : une fiche sans secret se voit et se retire, un secret
    // sans fiche resterait là sans que personne le sache.
    crate::secrets::remove(&project_id, &slot(&id))?;
    resume(&app, &id);
    list.retain(|e| e.id != id);
    let out = list.clone();
    save(&app, &all)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn un_compte_ne_sert_que_sur_son_site() {
        let e = "https://app.exemple.fr/login";
        assert!(fits(e, "https://app.exemple.fr/compte?x=1"));
        assert!(!fits(e, "http://app.exemple.fr/login"));
        assert!(!fits(e, "https://app.exemple.fr.pirate.io/login"));
        assert!(!fits(e, "https://exemple.fr/login"));
        assert!(!fits(e, "http://localhost:3000/login"));
        assert!(!fits("http://localhost:3000/login", "https://app.exemple.fr/login"));
        // Le même site servi par un worktree, sur un autre port.
        assert!(fits("http://localhost:3000/login", "http://127.0.0.1:3105/login"));
        assert!(!fits("data:text/html,a", "data:text/html,a"));
    }

    #[test]
    fn la_consigne_suit_la_page() {
        let e = |name: &str, url: &str, note: &str| Entry {
            id: name.into(),
            name: name.into(),
            url: url.into(),
            note: note.into(),
        };
        let all = [
            e("Prod", "https://a.fr/login", "lecture seule"),
            e("Préprod", "https://b.fr/login", "libre"),
            e("Muet", "https://a.fr/login", " "),
        ];
        let said = reminder(&all, "https://a.fr/clients").unwrap();
        assert!(said.contains("« Prod » : lecture seule") && !said.contains("Préprod") && !said.contains("Muet"));
        assert!(reminder(&all, "https://c.fr/").is_none());
    }

    #[test]
    fn les_secrets_se_masquent() {
        let s = [Secret { login: "tony@exemple.fr".into(), password: "hunter22".into() }, Secret { login: "admin".into(), password: "abc".into() }];
        let out = redact("tony@exemple.fr / hunter22 / admin / abc", &s);
        assert_eq!(out, "[identifiant du coffre] / [mot de passe du coffre] / admin / abc");
        // Un formulaire envoyé en GET met le mot de passe dans l'adresse.
        let s = [Secret { login: "a".into(), password: "é t&1!".into() }];
        assert_eq!(redact("http://x/?p=%C3%A9+t%261%21", &s), "http://x/?p=[mot de passe du coffre]");
    }
}
