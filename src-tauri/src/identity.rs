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
//!
//! **Un profil temporaire est une identité qui s'efface** (`temp`). Un agent en
//! crée un vide, y prépare ce qu'il veut faire essayer — connexion, réglages,
//! page, à sa façon — et le lien qu'il donne rouvre ce dossier-là. Better Vibes
//! n'en connaît que l'identifiant : ce qu'il contient regarde le projet.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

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
/// La couleur des profils temporaires, la même pour tous.
const TEMP_ACCENT: u8 = 9;
/// Sans servir pendant ce temps, un profil temporaire s'efface.
const TEMP_LIFE: Duration = Duration::from_secs(24 * 60 * 60);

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
    /// Un profil temporaire : préparé par un agent, ou né d'un lien.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub temp: bool,
    /// La conversation qui l'a préparé.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conversation: String,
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
    // Un profil temporaire ne se prend que par son identifiant : deux agents
    // peuvent en appeler un « Accueil ».
    if let Some(i) = all.iter().find(|i| if i.temp { i.id == name.trim() } else { same(i.said(), name) }) {
        return Ok(i.clone());
    }
    // Renommée, celle par défaut se dit encore ainsi.
    if same(name, DEFAULT) {
        return Ok(all.first().cloned().unwrap_or_default());
    }
    let names: Vec<String> = all.iter().filter(|i| !i.temp).map(|i| format!("« {} »", i.said())).collect();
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
///
/// Un profil temporaire s'ouvre tel qu'il a été préparé : on n'y tape rien, sauf
/// s'il est né d'un compte (`identity_for_account`).
pub fn for_test(app: &AppHandle, project_id: &str, profile: &str, identity: &str, account: &str) -> Result<(Identity, Option<Entry>), String> {
    if !profile.is_empty() {
        let who = by_id(app, project_id, profile)
            .ok()
            .filter(|i| i.temp)
            .ok_or("ce profil temporaire n'existe plus : demande à l'agent de le refaire")?;
        let entry = linked(app, project_id, &who);
        return Ok((who, entry));
    }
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

// ------------------------------------------------- les profils temporaires

fn new_id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Un profil vide. `account` : le compte du coffre qui le reconnecte, s'il n'est
/// fait que d'une connexion.
pub fn create_temp(app: &AppHandle, project_id: &str, name: &str, conversation: &str, account: &str) -> Result<Identity, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("il faut un nom : ce que l'humain lira sur l'onglet".into());
    }
    let one = Identity {
        id: new_id()?,
        name: name.chars().take(40).collect(),
        accent: TEMP_ACCENT,
        account: account.into(),
        temp: true,
        conversation: conversation.into(),
    };
    // Avant de l'écrire : sans date, le ménage le croirait oublié.
    touch(app, project_id, &one.id);
    {
        let _held = held(&LOCK);
        let mut all = load(app)?;
        all.entry(project_id.into()).or_default().push(one.clone());
        save(app, &all)?;
    }
    let _ = app.emit(CHANGED, project_id);
    Ok(one)
}

/// Quand il a servi : la date d'un fichier à côté de son dossier. Le client et le
/// service l'écrivent tous les deux, ce que `identities.json` ne supporterait pas.
fn stamp(app: &AppHandle, project_id: &str, id: &str) -> Option<PathBuf> {
    let dir = crate::preview::profile(app, project_id, id)?;
    Some(dir.with_file_name(format!("{}.used", dir.file_name()?.to_str()?)))
}

/// Ce profil sert. Sans effet sur une identité durable.
pub fn touch(app: &AppHandle, project_id: &str, id: &str) {
    if id.is_empty() {
        return;
    }
    if let Some(p) = stamp(app, project_id, id) {
        let _ = p.parent().map(std::fs::create_dir_all);
        if let Err(e) = std::fs::write(&p, b"") {
            log::warn!("[profils] date non gardée : {e}");
        }
    }
}

fn forgotten(app: &AppHandle, project_id: &str, id: &str) -> bool {
    let used = stamp(app, project_id, id).and_then(|p| std::fs::metadata(p).ok()).and_then(|m| m.modified().ok());
    used.is_none_or(|t| SystemTime::now().duration_since(t).is_ok_and(|d| d > TEMP_LIFE))
}

/// Le ménage. **Deux passages avant d'effacer** : un PC qui sort de veille trouve
/// tout vieux d'un coup, et la fenêtre qui a l'onglet ouvert n'a pas encore pu
/// redire qu'il sert (`preview::follow`).
pub fn sweep(app: AppHandle) {
    std::thread::spawn(move || {
        let mut before: Vec<(String, String)> = Vec::new();
        loop {
            std::thread::sleep(Duration::from_secs(12 * 60));
            let old: Vec<(String, String)> = load(&app)
                .unwrap_or_default()
                .into_iter()
                .flat_map(|(p, l)| l.into_iter().filter(|i| i.temp).map(move |i| (p.clone(), i.id)))
                .filter(|(p, id)| forgotten(&app, p, id))
                .collect();
            for (project, id) in old.iter().filter(|o| before.contains(o)) {
                if let Err(e) = tauri::async_runtime::block_on(remove(&app, project, id)) {
                    log::warn!("[profils] {e}");
                }
            }
            before = old;
        }
    });
}

/// Où se connecter avec ce compte sans toucher à la session de l'humain :
/// l'identité qui lui est liée, sinon un profil temporaire à lui. Rend un
/// identifiant, vide pour celle par défaut.
#[tauri::command(async)]
pub fn identity_for_account(app: AppHandle, project_id: String, account: String) -> Result<Identity, String> {
    let entry = vault::find(&app, &project_id, &account)?;
    let mut all = list(&app, &project_id)?;
    all.sort_by_key(|i| i.temp);
    if let Some(i) = all.into_iter().find(|i| i.account == entry.id) {
        return Ok(i);
    }
    if !crate::cdp::available() {
        return Ok(Identity::default());
    }
    create_temp(&app, &project_id, &entry.name, "", &entry.id)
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
        one.id = new_id()?;
    }
    if with_default(list.clone()).iter().any(|i| !i.temp && i.id != one.id && same(i.said(), one.said())) {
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
    let left = remove(&app, &project_id, &id).await?;
    Ok(shown(&app, left))
}

async fn remove(app: &AppHandle, project_id: &str, id: &str) -> Result<Vec<Identity>, String> {
    let left = {
        let _held = held(&LOCK);
        let mut all = load(app)?;
        let list = all.entry(project_id.to_string()).or_default();
        let known = list.len();
        list.retain(|i| i.id != id);
        let left = list.clone();
        if left.len() == known {
            return Ok(left);
        }
        save(app, &all)?;
        left
    };
    // Ses onglets se ferment à cette annonce.
    let _ = app.emit(CHANGED, project_id);
    if let Some(p) = stamp(app, project_id, id) {
        let _ = std::fs::remove_file(p);
    }
    crate::browser::forget(app, project_id, id).await?;
    Ok(left)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn who(id: &str, name: &str, account: &str) -> Identity {
        Identity { id: id.into(), name: name.into(), accent: 1, account: account.into(), ..Default::default() }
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
    fn un_profil_temporaire_ne_se_prend_que_par_son_identifiant() {
        let temp = |id: &str| Identity { temp: true, ..who(id, "Office", "") };
        let all = with_default(vec![temp("t1"), who("a", "Office", ""), temp("t2")]);
        assert_eq!(pick(&all, "Office").unwrap().id, "a");
        assert_eq!(pick(&all, " t2 ").unwrap().id, "t2");
        let e = pick(&with_default(vec![temp("t1")]), "Office").unwrap_err();
        assert!(!e.contains("Office ») dans") && e.matches("« ").count() == 2, "{e}");
        // Le fichier d'avant se relit, et une identité durable ne change pas de forme.
        let old: Identity = serde_json::from_str(r#"{"id":"a","name":"Office","accent":1,"account":""}"#).unwrap();
        assert!(!old.temp);
        assert!(!serde_json::to_string(&old).unwrap().contains("temp"));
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
