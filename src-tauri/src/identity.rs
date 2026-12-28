//! Les identités du navigateur : plusieurs sessions à la fois sur un même site.
//!
//! **Une identité, un dossier de navigateur.** Cookies, stockage et cache sont à
//! elle : « Admin » et « Office » restent connectés côte à côte sans se voir.
//! Celle par défaut (`id` vide) garde le dossier que le projet a toujours eu :
//! rien de ce qui était ouvert ne se ferme.
//!
//! **Un compte du coffre peut lui être lié.** Quand sa session expire,
//! `browser::reopen` la rouvre. Ici on ne garde que l'identifiant de la fiche du
//! coffre, jamais un secret.
//!
//! `identities.json`, dans les réglages de l'application et pas dans le dépôt,
//! comme `vault.json` : une session est à une personne et à sa machine.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::held::held;
use crate::vault::{self, Entry};

/// La liste a changé : l'aperçu redessine, et ferme ce qui n'a plus d'identité.
pub const CHANGED: &str = "identities://changed";
/// Le nom de celle par défaut, tant que personne ne lui en a donné un.
const DEFAULT: &str = "Par défaut";
/// Autant que de couleurs dans le thème (`data-accent`).
const COLORS: u8 = 12;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Identity {
    /// Vide : celle par défaut.
    pub id: String,
    /// Vide : celle par défaut, jamais nommée.
    pub name: String,
    /// Rang d'une couleur du thème.
    pub accent: u8,
    /// La fiche du coffre qui rouvre sa session. Vide : aucune.
    pub account: String,
}

impl Identity {
    pub fn said(&self) -> &str {
        if self.name.is_empty() { DEFAULT } else { &self.name }
    }
}

type All = BTreeMap<String, Vec<Identity>>;

static LOCK: Mutex<()> = Mutex::new(());

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(&dir);
    Ok(dir.join("identities.json"))
}

fn load(app: &AppHandle) -> Result<All, String> {
    match crate::fsx::read_text(path(app)?) {
        Ok(Some(raw)) => serde_json::from_str(&raw).map_err(|e| format!("identities.json illisible : {e}")),
        Ok(None) => Ok(All::new()),
        Err(e) => Err(format!("identities.json illisible : {e}")),
    }
}

fn save(app: &AppHandle, all: &All) -> Result<(), String> {
    let body = serde_json::to_string_pretty(all).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(path(app)?, body).map_err(|e| format!("écriture impossible : {e}"))
}

/// Celle par défaut en tête, écrite dans le fichier ou pas.
fn with_default(mut list: Vec<Identity>) -> Vec<Identity> {
    let first = list.iter().position(|i| i.id.is_empty()).map(|n| list.remove(n)).unwrap_or_default();
    list.insert(0, first);
    list
}

/// Une erreur, plutôt qu'une liste vide : prise pour « aucune identité », elle
/// ferait ouvrir une page dans la mauvaise session.
pub fn list(app: &AppHandle, project_id: &str) -> Result<Vec<Identity>, String> {
    Ok(with_default(load(app)?.remove(project_id).unwrap_or_default()))
}

pub fn by_id(app: &AppHandle, project_id: &str, id: &str) -> Result<Identity, String> {
    list(app, project_id)?
        .into_iter()
        .find(|i| i.id == id)
        .ok_or_else(|| "cette identité n'existe plus".to_string())
}

fn same(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

fn pick(all: &[Identity], name: &str) -> Result<Identity, String> {
    if let Some(i) = all.iter().find(|i| same(i.said(), name)) {
        return Ok(i.clone());
    }
    // Renommée, celle par défaut se dit encore ainsi.
    if same(name, DEFAULT) {
        return Ok(all.first().cloned().unwrap_or_default());
    }
    let names: Vec<String> = all.iter().map(|i| format!("« {} »", i.said())).collect();
    Err(format!(
        "aucune identité « {name} » dans ce projet. Il y a : {}. L'humain en ajoute dans Réglages du projet > Aperçu",
        names.join(", ")
    ))
}

pub fn find(app: &AppHandle, project_id: &str, name: &str) -> Result<Identity, String> {
    pick(&list(app, project_id)?, name)
}

/// Le compte lié, s'il est toujours dans le coffre.
pub fn linked(app: &AppHandle, project_id: &str, who: &Identity) -> Option<Entry> {
    if who.account.is_empty() {
        return None;
    }
    vault::list(app, project_id).into_iter().find(|e| e.id == who.account)
}

/// Le compte avec lequel se connecter dans cette identité.
///
/// Un autre que le sien est refusé : elle se dirait « Office » et serait
/// connectée en admin.
pub fn account_for(who: &Identity, linked: Option<Entry>, asked: Option<Entry>) -> Result<Option<Entry>, String> {
    match (linked, asked) {
        (Some(own), Some(other)) if own.id != other.id => Err(format!(
            "l'identité « {} » est liée au compte « {} », pas à « {} » : ouvre la page dans une autre identité",
            who.said(),
            own.name,
            other.name
        )),
        (own, asked) => Ok(asked.or(own)),
    }
}

/// L'identité et le compte d'un essai (`preview::browser_test`). Un compte
/// demandé seul va dans l'identité qui lui est liée : se connecter ailleurs
/// remplacerait la session qui s'y trouve.
pub fn for_test(app: &AppHandle, project_id: &str, identity: &str, account: &str) -> Result<(Identity, Option<Entry>), String> {
    let asked = if account.is_empty() { None } else { Some(vault::find(app, project_id, account)?) };
    let all = list(app, project_id)?;
    let who = match (&asked, identity) {
        (Some(e), "") => all.iter().find(|i| i.account == e.id).unwrap_or(&all[0]).clone(),
        (None, "") => all[0].clone(),
        (_, name) => pick(&all, name)?,
    };
    // Rien de demandé : la page s'ouvre, et ne se connecte que si elle le réclame.
    if asked.is_none() && identity.is_empty() {
        return Ok((who, None));
    }
    let entry = account_for(&who, linked(app, project_id, &who), asked)?;
    Ok((who, entry))
}

// ------------------------------------------------------------- les commandes

/// Ce que l'écran montre : l'identité, et si sa reconnexion est suspendue.
#[derive(Serialize)]
pub struct Shown {
    #[serde(flatten)]
    identity: Identity,
    paused: bool,
}

fn shown(app: &AppHandle, list: Vec<Identity>) -> Vec<Shown> {
    with_default(list)
        .into_iter()
        .map(|identity| Shown { paused: vault::paused(app, &identity.account), identity })
        .collect()
}

#[tauri::command(async)]
pub fn identity_list(app: AppHandle, project_id: String) -> Result<Vec<Shown>, String> {
    let list = list(&app, &project_id)?;
    Ok(shown(&app, list))
}

/// Ajoute ou modifie. `create` distingue une neuve de celle par défaut, dont
/// l'identifiant est vide aussi.
#[tauri::command(async)]
pub fn identity_save(app: AppHandle, project_id: String, identity: Identity, create: bool) -> Result<Vec<Shown>, String> {
    // Ailleurs, les dossiers de navigateur ne séparent rien : deux identités y
    // partageraient leurs sessions en disant le contraire.
    if create && !crate::cdp::available() {
        return Err("les identités ne marchent que sous Windows pour l'instant".into());
    }
    let _held = held(&LOCK);
    let mut all = load(&app)?;
    let list = all.entry(project_id.clone()).or_default();
    let mut one = Identity { name: identity.name.trim().to_string(), accent: identity.accent % COLORS, ..identity };
    if one.name.is_empty() && (create || !one.id.is_empty()) {
        return Err("il faut un nom".into());
    }
    if create {
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        one.id = bytes.iter().map(|b| format!("{b:02x}")).collect();
    }
    if with_default(list.clone()).iter().any(|i| i.id != one.id && same(i.said(), one.said())) {
        return Err(format!("« {} » existe déjà", one.said()));
    }
    if !one.account.is_empty() {
        if !vault::list(&app, &project_id).iter().any(|e| e.id == one.account) {
            return Err("ce compte n'est plus dans le coffre".into());
        }
        // Enregistrer, c'est redemander d'essayer.
        vault::resume(&app, &one.account);
    }
    match list.iter().position(|i| i.id == one.id) {
        Some(n) => list[n] = one,
        None if create || one.id.is_empty() => list.push(one),
        None => return Err("cette identité n'existe plus".into()),
    }
    let out = list.clone();
    save(&app, &all)?;
    let _ = app.emit(CHANGED, &project_id);
    Ok(shown(&app, out))
}

/// Supprime une identité et tout ce que son navigateur gardait.
#[tauri::command]
pub async fn identity_delete(app: AppHandle, project_id: String, id: String) -> Result<Vec<Shown>, String> {
    if id.is_empty() {
        return Err("l'identité par défaut ne se supprime pas".into());
    }
    let left = {
        let _held = held(&LOCK);
        let mut all = load(&app)?;
        let list = all.entry(project_id.clone()).or_default();
        let known = list.len();
        list.retain(|i| i.id != id);
        let left = list.clone();
        if left.len() == known {
            return Ok(shown(&app, left));
        }
        save(&app, &all)?;
        left
    };
    // Ses onglets se ferment à cette annonce.
    let _ = app.emit(CHANGED, &project_id);
    crate::browser::forget(&app, &project_id, &id).await?;
    Ok(shown(&app, left))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn who(id: &str, name: &str, account: &str) -> Identity {
        Identity { id: id.into(), name: name.into(), accent: 1, account: account.into() }
    }
    fn entry(id: &str) -> Entry {
        Entry { id: id.into(), name: id.into(), ..Default::default() }
    }

    #[test]
    fn celle_par_defaut_est_toujours_la_en_tete() {
        assert_eq!(with_default(vec![]), [Identity::default()]);
        let all = with_default(vec![who("a", "Office", ""), who("", "Admin", "")]);
        assert_eq!(all.iter().map(|i| i.said()).collect::<Vec<_>>(), ["Admin", "Office"]);
    }

    #[test]
    fn une_identite_se_trouve_par_son_nom() {
        let all = with_default(vec![who("", "Admin", ""), who("a", "Office Couserans", "")]);
        assert_eq!(pick(&all, " office couserans").unwrap().id, "a");
        assert_eq!(pick(&all, "par défaut").unwrap().said(), "Admin");
        let e = pick(&all, "Visiteur").unwrap_err();
        assert!(e.contains("« Admin », « Office Couserans »"), "{e}");
    }

    #[test]
    fn une_identite_ne_prend_pas_le_compte_d_une_autre() {
        let office = who("a", "Office", "office");
        assert!(account_for(&office, Some(entry("office")), Some(entry("admin"))).is_err());
        assert_eq!(account_for(&office, Some(entry("office")), None).unwrap().unwrap().id, "office");
        assert_eq!(account_for(&who("b", "Libre", ""), None, Some(entry("admin"))).unwrap().unwrap().id, "admin");
        assert!(account_for(&who("b", "Libre", ""), None, None).unwrap().is_none());
    }
}
