//! Les déploiements du projet — ce qui se livre, vu depuis le poste.
//!
//! **Pas un service.** Un service est un processus local : un port, un verrou,
//! un start/stop. Un déploiement est un état **distant**, en lecture seule —
//! le geste de livraison reste `git push`, l'application regarde ce qu'il en
//! advient. D'où un module à part, sur le modèle de `bookmarks.rs`, plutôt
//! qu'une entrée de plus dans `services.json` avec un bouton « démarrer » qui
//! ne voudrait rien dire.
//!
//! Trois choses vivent à trois endroits, et la frontière est le sujet :
//!
//! - **la cible** (`.better-vibes/deploys.json`, dans le dépôt, §6) : où ce
//!   projet se livre est du travail partagé — qui clone sait où regarder ;
//! - **les clés** (`deploy-keys.json` dans le dossier de config de
//!   l'application, valeurs au coffre) : hors du dépôt, parce qu'une clé n'est
//!   pas du travail — et **communes au poste**, parce qu'un jeton Vercel ouvre
//!   un *compte*, pas un projet. Elles ont été rangées par projet le temps
//!   d'une version, pour que l'écran d'un projet ne montre pas les clés des
//!   autres ; ça s'est payé plus cher que ça ne rapportait. Le même jeton
//!   était à recoller dans chaque dépôt, et à remplacer autant de fois le jour
//!   où il tourne. Ce qui appartient au projet, c'est la **cible** ; la clé
//!   appartient à la personne, donc aux préférences ;
//! - **le lien entre les deux** : nulle part. Une cible ne nomme pas sa clé —
//!   on essaie celles du poste, et on retient celle qui répond. Une cible
//!   survit donc au remplacement d'une clé sans qu'on ait rien à retoucher.
//!
//! On ne demande à l'humain que ce que lui seul sait : sa clé. Le reste —
//! l'identifiant du projet, l'équipe — se **choisit** dans une liste que
//! Vercel fournit, il ne se recopie pas depuis un écran de réglages.
//!
//! Les appels sortent d'ici, côté Rust : la clé ne traverse jamais la
//! webview, et la CSP n'aura pas besoin d'une exception par fournisseur.
//! Un fournisseur aujourd'hui (Vercel). La frontière est le `match` de
//! `fetch_target` : un deuxième fournisseur est un bras de plus dans le
//! `match`, pas une abstraction de plus.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::projects::SharedStore;
use crate::held::held;

const DIR: &str = ".better-vibes";
const FILE: &str = "deploys.json";
const KEYS_FILE: &str = "deploy-keys.json";

/// Une cible de déploiement : « ce projet se livre là ».
///
/// Une liste et pas un champ unique : un dépôt livre souvent deux choses — le
/// front chez l'un, l'API chez l'autre — et une cible par ligne coûte moins
/// qu'une deuxième vérité le jour où ça arrive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    /// Tirée par l'interface à la création, stable ensuite.
    pub id: String,
    /// `vercel` — le seul aujourd'hui. Le nom reste dans le fichier pour que
    /// le jour d'un deuxième, les cibles existantes n'aient rien à migrer.
    pub provider: String,
    /// Ce que l'humain lit dans le panneau. Vient du nom du projet chez le
    /// fournisseur, puisqu'on l'y a choisi.
    pub name: String,
    /// L'identifiant du projet **chez le fournisseur**.
    #[serde(default)]
    pub project: String,
    /// L'équipe, quand le projet n'est pas personnel. Vide sinon.
    #[serde(default)]
    pub team: String,
    /// Les branches suivies. Le panneau ne montre que **le dernier**
    /// déploiement de chacune — c'est la question qu'on se pose (« où en est
    /// main ? »), pas l'historique. Vide : le dernier tout court, toutes
    /// branches confondues.
    #[serde(default)]
    pub branches: Vec<String>,
}

/// Une clé du projet : son étiquette, jamais sa valeur.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    pub id: String,
    pub provider: String,
    /// Le nom que l'humain lui donne. Vide à la saisie : on prend le compte.
    ///
    /// C'était le compte et rien d'autre, pour la raison qu'« une étiquette
    /// qu'on invente finit par mentir ». La raison était bonne, la conclusion
    /// non : deux jetons du même compte — l'un personnel, l'autre au nom d'une
    /// équipe — ne se distinguent par *aucun* mot du fournisseur. Le nom saisi
    /// distingue, le compte vérifié garde l'étiquette honnête, et ils tiennent
    /// côte à côte.
    pub label: String,
    /// Le compte qu'elle ouvre — lu chez le fournisseur à l'ajout, jamais
    /// saisi : c'est aussi la preuve que la clé ouvre quelque chose.
    #[serde(default)]
    pub account: String,
}

/// Un projet proposé au choix, chez le fournisseur.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub project: String,
    pub name: String,
    pub team: String,
    /// Le nom de l'équipe, pour lire la liste — vide pour le compte personnel.
    pub team_name: String,
}

/// Un déploiement, ramené au vocabulaire de la maison — plus aucun mot du
/// fournisseur ne sort de ce module.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deployment {
    pub id: String,
    /// La cible qui l'a rapporté (`Target.id`).
    pub target: String,
    /// `queued` · `building` · `ready` · `error` · `canceled`.
    pub state: String,
    /// `production` ou `preview`.
    pub env: String,
    pub branch: String,
    pub commit: String,
    pub message: String,
    pub url: String,
    /// Epoch en millisecondes.
    pub created: i64,
}

/// Le rapport d'une lecture : ce qu'on a vu, et ce qui n'a pas répondu.
///
/// Une cible en panne ne doit pas cacher l'autre : trois déploiements lus et
/// une erreur se montrent **ensemble**, pas l'un ou l'autre.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fetched {
    pub list: Vec<Deployment>,
    pub errors: Vec<String>,
}

// ------------------------------------------------------------------- cibles

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    let root = held(&store)
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    Ok(root.join(DIR).join(FILE))
}

/// Les cibles du projet. `pub` parce que le serveur MCP en a besoin : c'est
/// dans cette liste qu'un agent choisit ce qu'il surveille, et il n'y a pas de
/// seconde source.
pub fn load(store: &SharedStore, project_id: &str) -> Vec<Target> {
    path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Vec<Target>>(&raw).ok())
        .unwrap_or_default()
}

// -------------------------------------------------------------------- clés

fn keys_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join(KEYS_FILE))
}

/// Les clés du poste. Une liste, dans l'ordre où elles ont été ajoutées.
fn keys_load(app: &tauri::AppHandle) -> Vec<Key> {
    let Some(p) = keys_path(app) else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(&p) else {
        return Vec::new();
    };
    if let Ok(list) = serde_json::from_str::<Vec<Key>>(&raw) {
        return list;
    }

    /* Le fichier d'entre-deux : une table `projet → clés`.
     *
     * Cette fois rien n'est perdu — on sait de quel projet chaque clé vient,
     * donc où sa valeur dort au coffre, et on peut la déplacer. Le passage
     * précédent avait dû abandonner les clés du poste faute de savoir dans
     * quel projet les ranger ; dans ce sens-là, la question ne se pose pas :
     * tout se range au même endroit.
     *
     * Une `BTreeMap` et pas une `HashMap` : le tri arbitre les doublons — le
     * même jeton collé dans trois projets ne doit pas donner trois lignes —
     * et un ordre de parcours au hasard ferait de ce choix un tirage au sort.
     *
     * Le fichier est réécrit dans la foulée : c'est ce qui fait de ce passage
     * un aller simple plutôt qu'un effet de bord à chaque lecture. */
    if let Ok(table) = serde_json::from_str::<std::collections::BTreeMap<String, Vec<Key>>>(&raw) {
        let Some(list) = adopt(table) else {
            log::warn!(
                "[deploys] le coffre n'a pas répondu : les clés restent rangées par projet, \
                 on réessaiera au prochain démarrage."
            );
            return Vec::new();
        };
        log::info!("[deploys] {} clé(s) rendues au poste.", list.len());
        let _ = keys_save(app, &list);
        return list;
    }
    Vec::new()
}

/// Rapatrie les clés rangées par projet : la valeur change de nom au coffre,
/// la ligne perd son projet, et les doublons tombent.
///
/// `None` quand le coffre ne répond pas — et **rien n'est réécrit** alors. Un
/// service de secrets verrouillé ou absent fait échouer *toutes* les lectures :
/// prendre ça pour « ces clés n'ont plus de valeur » viderait le registre d'un
/// coup, en laissant les jetons dans un coffre que plus personne ne sait
/// nommer. Réessayer au prochain démarrage coûte une lecture ; se tromper coûte
/// les clés de quelqu'un.
fn adopt(table: std::collections::BTreeMap<String, Vec<Key>>) -> Option<Vec<Key>> {
    let mut out: Vec<Key> = Vec::new();
    for (project, keys) in table {
        for mut key in keys {
            let old = entry(&format!("{project}/deploys/{}", key.id)).ok()?;
            let token = match old.get_password() {
                Ok(t) => t,
                // Rien sous ce nom : la clé n'a plus de valeur, sa ligne ne
                // vaut plus rien non plus.
                Err(keyring::Error::NoEntry) => continue,
                Err(_) => return None,
            };
            // Le même compte, le même nom, le même fournisseur : c'est le
            // jeton qu'on a recollé projet après projet, et c'est précisément
            // la corvée qui fait revenir les clés au poste. Sa valeur en trop
            // sort du coffre — un jeton vivant que plus une ligne de code ne
            // sait nommer y resterait pour toujours.
            let twin = out.iter().any(|k| {
                k.provider == key.provider && k.account == key.account && k.label == key.label
            });
            if twin {
                let _ = old.delete_credential();
                continue;
            }
            // Deux projets ont pu tirer le même identifiant à la milliseconde
            // près ; dans la même liste, le second écraserait la valeur du
            // premier.
            while out.iter().any(|k| k.id == key.id) {
                key.id.push('x');
            }
            // La nouvelle valeur d'abord, l'ancienne effacée ensuite : à
            // s'arrêter entre les deux, on préfère un jeton en double à un
            // jeton disparu.
            token_entry(&key.id).ok()?.set_password(&token).ok()?;
            let _ = old.delete_credential();
            out.push(key);
        }
    }
    Some(out)
}

fn keys_save(app: &tauri::AppHandle, list: &[Key]) -> Result<(), String> {
    let p = keys_path(app).ok_or("config folder not found")?;
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))
}

fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("better-vibes", name).map_err(|e| format!("coffre indisponible : {e}"))
}

/// La valeur, au coffre. Sans préfixe de projet : la clé n'appartient à aucun
/// — c'est un compte chez un fournisseur, et le poste entier s'en sert.
fn token_entry(key_id: &str) -> Result<keyring::Entry, String> {
    entry(&format!("deploys/{key_id}"))
}

fn token_read(key_id: &str) -> Result<String, String> {
    Ok(token_entry(key_id)?
        .get_password()
        .map_err(|_| "clé absente du coffre")?
        .trim()
        .to_string())
}

/// La clé qui a répondu pour une cible, retenue le temps de la session : on
/// réessaie celle-là d'abord, et les autres seulement si elle se met à
/// refuser. Jamais écrite nulle part — c'est un raccourci, pas un lien.
fn worked() -> &'static Mutex<HashMap<String, String>> {
    static MAP: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Les clés du fournisseur, celle qui a déjà répondu pour cette cible en tête.
fn keys_for(app: &tauri::AppHandle, project_id: &str, target: &Target) -> Vec<Key> {
    let mut keys: Vec<Key> = keys_load(app)
        .into_iter()
        .filter(|k| k.provider == target.provider)
        .collect();
    // Deux projets peuvent avoir tiré le même identifiant de cible à la même
    // milliseconde : le raccourci est nommé par les deux ensemble.
    if let Some(best) = held(&worked()).get(&format!("{project_id}:{}", target.id)) {
        keys.sort_by_key(|k| k.id != *best);
    }
    keys
}

/// Essaie les clés du fournisseur jusqu'à ce qu'une réponde, et la retient.
fn with_token<T>(
    app: &tauri::AppHandle,
    project_id: &str,
    target: &Target,
    call: impl Fn(&str) -> Result<T, String>,
) -> Result<T, String> {
    let keys = keys_for(app, project_id, target);
    if keys.is_empty() {
        return Err("aucune clé de déploiement — ajoute-en une dans les préférences".into());
    }
    let mut last = String::new();
    for key in &keys {
        let token = match token_read(&key.id) {
            Ok(t) => t,
            Err(e) => {
                last = e;
                continue;
            }
        };
        match call(&token) {
            Ok(v) => {
                held(&worked())
                    .insert(format!("{project_id}:{}", target.id), key.id.clone());
                return Ok(v);
            }
            Err(e) => last = e,
        }
    }
    Err(last)
}

// ------------------------------------------------------------------- commands

#[tauri::command]
pub fn deploys_read(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Target> {
    load(&store, &project_id)
}

#[tauri::command]
pub fn deploys_write(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    targets: Vec<Target>,
) -> Result<Vec<Target>, String> {
    // On range ce qui désigne quelque chose ; une ligne sans projet ne peut
    // rien rapporter et ne mérite pas d'être versionnée.
    let list: Vec<Target> = targets
        .into_iter()
        .map(|t| Target {
            id: t.id.trim().to_string(),
            provider: t.provider.trim().to_lowercase(),
            name: t.name.trim().to_string(),
            project: t.project.trim().to_string(),
            team: t.team.trim().to_string(),
            branches: {
                let mut seen = std::collections::HashSet::new();
                t.branches
                    .iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                    .collect()
            },
        })
        .filter(|t| !t.id.is_empty() && !t.provider.is_empty() && !t.project.is_empty())
        .collect();

    let p = path(&store, &project_id)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))?;
    Ok(list)
}

#[tauri::command]
pub fn deploy_keys_list(app: tauri::AppHandle) -> Vec<Key> {
    keys_load(&app)
}

/// Ajoute une clé au poste. Le nom est libre, le compte est lu chez le
/// fournisseur — vérifier tout de suite, c'est refuser une clé morte au moment
/// où l'on peut encore la recoller, plutôt qu'au premier rafraîchissement.
///
/// **Rien n'est remplacé.** Deux clés du même compte étaient prises pour la
/// même clé recollée, et la seconde chassait la première : ajouter un accès
/// personnel effaçait celui de l'équipe, silencieusement. C'est précisément le
/// cas normal — un compte, plusieurs jetons de portées différentes. Le nom est
/// là pour les distinguer ; retirer se fait à la main, jamais par déduction.
#[tauri::command]
pub async fn deploy_key_add(
    app: tauri::AppHandle,
    provider: String,
    label: String,
    token: String,
) -> Result<Vec<Key>, String> {
    let provider = provider.trim().to_lowercase();
    let token = token.trim().to_string();
    let label = label.trim().to_string();
    if token.is_empty() {
        return Err("clé vide".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let account = match provider.as_str() {
            "vercel" => vercel::whoami(&token)?,
            other => return Err(format!("fournisseur inconnu : {other}")),
        };

        let mut list = keys_load(&app);
        // L'horloge à la milliseconde suffisait quand un doublon était écrasé.
        // Plus rien ne l'est : deux clés collées coup sur coup doivent porter
        // deux identifiants, sinon la seconde écrase la valeur de la première
        // au coffre.
        let mut id = format!(
            "{:x}",
            std::time::UNIX_EPOCH.elapsed().map(|d| d.as_millis()).unwrap_or(0)
        );
        while list.iter().any(|k| k.id == id) {
            id.push('x');
        }
        token_entry(&id)?
            .set_password(&token)
            .map_err(|e| format!("cannot write to the vault: {e}"))?;
        list.push(Key {
            id,
            provider,
            label: if label.is_empty() { account.clone() } else { label },
            account,
        });
        keys_save(&app, &list)?;
        Ok(list)
    })
    .await
    .map_err(|e| format!("ajout interrompu : {e}"))?
}

/// **`async`** : retirer une clé la retire du coffre, et le coffre est un
/// service du système. Une attente hors processus sur le fil de l'interface est
/// ce qui gèle l'application — voir le commentaire en tête de `secrets.rs`.
#[tauri::command]
pub async fn deploy_key_remove(app: tauri::AppHandle, id: String) -> Result<Vec<Key>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(entry) = token_entry(&id) {
            let _ = entry.delete_credential();
        }
        let list: Vec<Key> = keys_load(&app).into_iter().filter(|k| k.id != id).collect();
        keys_save(&app, &list)?;
        Ok(list)
    })
    .await
    .map_err(|e| format!("retrait de la clé interrompu : {e}"))?
}

/// Tout ce qu'une clé donne à voir : ses équipes, leurs projets, les siens.
/// C'est la liste dans laquelle on **choisit** — le contraire d'un champ
/// `projectId` à recopier.
#[tauri::command]
pub async fn deploy_projects(key_id: String) -> Result<Vec<Choice>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let token = token_read(&key_id)?;
        vercel::projects(&token)
    })
    .await
    .map_err(|e| format!("lecture des projets interrompue : {e}"))?
}

/// Les branches qu'un projet a déployées récemment, la plus fraîche en tête.
///
/// Il n'y a pas de « liste des branches » chez Vercel : une branche n'existe
/// pour lui que par ses déploiements. On lit donc les derniers et on relève
/// les noms — ce qui est exactement la bonne définition ici : une branche
/// jamais déployée n'a pas de « dernier » à suivre.
#[tauri::command]
pub async fn deploy_branches(
    key_id: String,
    project: String,
    team: String,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let token = token_read(&key_id)?;
        vercel::branches(&token, &project, &team)
    })
    .await
    .map_err(|e| format!("lecture des branches interrompue : {e}"))?
}

/// Lit les derniers déploiements de toutes les cibles.
///
/// **`async` obligatoire** : chaque cible est un aller-retour HTTP, et le
/// panneau interroge en arrivant — sur le thread principal, ouvrir un projet
/// gèlerait la fenêtre le temps que Vercel réponde.
#[tauri::command]
pub async fn deploys_fetch(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Fetched, String> {
    let targets = load(&store, &project_id);

    tauri::async_runtime::spawn_blocking(move || {
        let mut list = Vec::new();
        let mut errors = Vec::new();
        for target in &targets {
            match fetch_target(&app, &project_id, target) {
                Ok(mut d) => list.append(&mut d),
                Err(e) => errors.push(format!("{} : {e}", target.name)),
            }
        }
        // Toutes cibles confondues, du plus récent au plus ancien : le panneau
        // raconte « ce qui vient de se livrer », pas une cible après l'autre.
        list.sort_by(|a, b| b.created.cmp(&a.created));
        Fetched { list, errors }
    })
    .await
    .map_err(|e| format!("lecture des déploiements interrompue : {e}"))
}

/// Le journal de build d'un déploiement — pour le donner à l'agent quand ça
/// casse. On ne le montre pas nous-mêmes : un journal se lit dans une
/// conversation, où l'on peut répondre « corrige ».
#[tauri::command]
pub async fn deploy_log(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    target_id: String,
    deployment_id: String,
) -> Result<String, String> {
    let target = load(&store, &project_id)
        .into_iter()
        .find(|t| t.id == target_id)
        .ok_or("cible inconnue")?;

    tauri::async_runtime::spawn_blocking(move || match target.provider.as_str() {
        "vercel" => with_token(&app, &project_id, &target, |token| {
            vercel::log(token, &target, &deployment_id)
        }),
        other => Err(format!("fournisseur inconnu : {other}")),
    })
    .await
    .map_err(|e| format!("lecture du journal interrompue : {e}"))?
}

/// La frontière fournisseur. Un deuxième = un bras de plus ici.
fn fetch_target(
    app: &tauri::AppHandle,
    project_id: &str,
    target: &Target,
) -> Result<Vec<Deployment>, String> {
    match target.provider.as_str() {
        "vercel" => with_token(app, project_id, target, |token| vercel::fetch(token, target)),
        other => Err(format!("fournisseur inconnu : {other}")),
    }
}

// ---------------------------------------------------------------------- guet
//
// **Le pendant de `runs::watch`, pour ce qui se livre.** Un `git push` rend la
// main tout de suite ; ce qu'il déclenche dure des minutes et se termine chez
// quelqu'un d'autre. Sans guetteur, un agent annonce « poussé » et tient le
// travail pour fini — il n'a aucun moyen d'apprendre que le build a cassé. Le
// panneau, lui, ne le sait que tant qu'une fenêtre le regarde : son sondage vit
// dans un composant React, et un onglet démonté n'attend plus rien.
//
// **Rien n'est sondé depuis la situation.** Le préambule part à chaque tour :
// y glisser un appel HTTP ferait payer un aller-retour Vercel à chaque message,
// et un fournisseur lent retarderait la conversation elle-même. Le guetteur
// sonde dans son fil à lui ; la situation ne fait que lire ce qu'il a laissé.

/// L'intervalle de sondage. Vercel n'a pas de rappel qui nous parvienne — on
/// regarde, donc. Quinze secondes ne se voient pas à l'échelle d'un build et ne
/// pèsent rien à celle d'une API.
const BEAT: Duration = Duration::from_secs(15);

/// Combien de temps on attend qu'un déploiement **apparaisse**.
///
/// Passé ce délai on le dit, au lieu de se taire : une branche que le
/// fournisseur ne connaît pas ne produira jamais rien, et un guetteur muet
/// laisserait croire qu'on attend encore.
const APPEAR_MAX: Duration = Duration::from_secs(20 * 60);

/// Et combien de temps on suit un build une fois qu'il est parti.
const BUILD_MAX: Duration = Duration::from_secs(30 * 60);

/// Combien de pannes de suite avant de renoncer. Un réseau qui hoquette ne doit
/// pas tuer le guet ; une clé révoquée ne doit pas le faire tourner vingt
/// minutes pour rien.
const GIVE_UP: u32 = 5;

/// Ce qui part **dans le tour** quand un build casse.
///
/// La fin du journal, pas tout : `vercel::log` en garde déjà 20 000 pour qui le
/// demande, mais une nouvelle qui s'invite au milieu d'un tour doit tenir en
/// quelques lignes. Le reste est à un appel de `deploy_log`.
const NEWS_MAX: usize = 2_000;

/// Une surveillance : « le prochain déploiement de cette branche ».
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watch {
    pub project: String,
    pub target: String,
    /// Le nom de la cible, pour que la nouvelle se lise sans table de
    /// correspondance.
    pub name: String,
    pub branch: String,
    /// Le fil qui a armé : c'est à lui, et à personne d'autre, qu'on parlera.
    pub conversation: String,
    /// Le déploiement suivi, dès qu'il est apparu. Vide tant qu'on attend.
    pub deployment: String,
    /// Vide tant que le guet court. Sinon `ready` · `error` · `canceled` tels
    /// que le fournisseur les donne, ou l'un des trois verdicts qui ne viennent
    /// pas de lui : `none` (rien n'est parti), `timeout` (le build n'en finit
    /// pas), `unreachable` (on n'a pas pu regarder).
    pub outcome: String,
    pub url: String,
    /// L'heure de l'armement, en millisecondes. Elle ordonne la liste — et elle
    /// sert de signature : un guet dont l'heure ne correspond plus à ce que
    /// porte le registre a été remplacé, et se retire sans rien dire.
    pub since: u64,
}

/// Les surveillances, par `projet:cible:branche`.
///
/// Une par branche suivie, donc bornée par construction — et ré-armer remplace
/// au lieu d'empiler. Elle meurt avec l'application, ce qui est exact : « le
/// prochain déploiement » est une question de maintenant, pas du travail à
/// ranger dans le dépôt.
fn watches() -> &'static Mutex<HashMap<String, Watch>> {
    static W: OnceLock<Mutex<HashMap<String, Watch>>> = OnceLock::new();
    W.get_or_init(Default::default)
}

fn watch_key(project_id: &str, target: &str, branch: &str) -> String {
    format!("{project_id}:{target}:{branch}")
}

fn now_ms() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Un état dont on ne bougera plus. Tout le guet tient à cette question.
fn settled(state: &str) -> bool {
    matches!(state, "ready" | "error" | "canceled")
}

/// **La question du guet, isolée** : ce que le fournisseur vient de rendre
/// nous concerne-t-il ?
///
/// Trois réponses, et les confondre donne trois pannes différentes :
///
/// - on ne suit rien, et l'on revoit ce qu'on voyait à l'armement — rien n'est
///   parti. C'est l'état normal des trente secondes qui suivent un push, et le
///   prendre pour un verdict annoncerait le build **précédent** à la place du
///   nôtre ;
/// - on ne suit rien, et l'identifiant a changé : c'est le prochain, celui
///   qu'on attendait ;
/// - on suit déjà, et l'identifiant a changé : un push plus récent a supplanté
///   le nôtre. C'est lui la question désormais — personne n'attend le verdict
///   d'un build que le suivant a rendu caduc.
///
/// Le cas limite est celui où repère et suivi sont le **même** : c'est ce qui
/// arrive quand on arme sur un build déjà en vol. La première clause le tient.
fn concerns(following: Option<&str>, baseline: Option<&str>, id: &str) -> bool {
    following == Some(id) || baseline != Some(id)
}

/// Le dernier déploiement d'une branche, ou rien si elle n'en a jamais eu.
///
/// Une cible **de circonstance** plutôt qu'une seconde requête écrite à la
/// main : `fetch` sait déjà interroger une branche et essayer les préfixes de
/// forge, on lui donne donc la branche qu'on veut. Le jour d'un deuxième
/// fournisseur, ce chemin-ci n'aura rien à apprendre.
fn latest(
    app: &AppHandle,
    project_id: &str,
    target: &Target,
    branch: &str,
) -> Result<Option<Deployment>, String> {
    let one = Target {
        branches: vec![branch.to_string()],
        ..target.clone()
    };
    Ok(fetch_target(app, project_id, &one)?.into_iter().next())
}

/// La fin du journal d'un build cassé, taillée pour un tour de conversation.
fn tail(app: &AppHandle, project_id: &str, target: &Target, id: &str) -> Option<String> {
    let full = with_token(app, project_id, target, |token| vercel::log(token, target, id)).ok()?;
    if full.len() <= NEWS_MAX {
        return Some(full);
    }
    let mut cut = full.len() - NEWS_MAX;
    while cut < full.len() && !full.is_char_boundary(cut) {
        cut += 1;
    }
    Some(format!("[…]\n{}", &full[cut..]))
}

/// On a adopté un déploiement : le registre doit le savoir, sinon l'écran et la
/// situation continuent d'annoncer une attente.
fn note(key: &str, d: &Deployment) {
    if let Some(w) = held(&watches()).get_mut(key) {
        w.deployment = d.id.clone();
        w.url = d.url.clone();
    }
}

/// Le verdict : on range, et on le dit.
///
/// **Une seule sortie pour tout le guet.** Il y a six façons d'en finir, et six
/// émissions dispersées auraient fini par diverger — l'une oubliant le journal,
/// l'autre le nom de la cible.
///
/// `detail` dit deux choses selon le verdict, et c'est assumé : la fin du
/// journal quand le build a cassé, la raison quand on n'a pas pu regarder. Dans
/// les deux cas c'est « ce qu'il faut lire pour comprendre », et le texte qui
/// l'introduit est choisi par celui qui l'affiche.
fn settle(
    app: &AppHandle,
    key: &str,
    outcome: &str,
    found: Option<&Deployment>,
    detail: Option<String>,
) {
    let done = {
        let mut all = held(&watches());
        let Some(w) = all.get_mut(key) else { return };
        w.outcome = outcome.to_string();
        if let Some(d) = found {
            w.deployment = d.id.clone();
            w.url = d.url.clone();
        }
        w.clone()
    };

    let _ = app.emit(
        "deploys://ended",
        serde_json::json!({
            "projectId": done.project,
            "conversation": done.conversation,
            "target": done.target,
            "name": done.name,
            "branch": done.branch,
            "deployment": done.deployment,
            "outcome": done.outcome,
            "url": done.url,
            "commit": found.map(|d| d.commit.clone()).unwrap_or_default(),
            "message": found.map(|d| d.message.clone()).unwrap_or_default(),
            "detail": detail.unwrap_or_default(),
        }),
    );
}

/// Arme une surveillance et rend ce qu'elle va suivre.
///
/// **La première lecture est synchrone**, et c'est ce qui permet de répondre
/// autre chose qu'« entendu » : on sait dire, sur-le-champ, si un build tourne
/// déjà ou si l'on attend le suivant. Un aller-retour dans un appel d'outil est
/// exactement ce qu'un appel d'outil est censé coûter.
pub fn arm(
    app: &AppHandle,
    project_id: &str,
    conversation: &str,
    target: Target,
    branch: String,
) -> Result<Watch, String> {
    let seen = latest(app, project_id, &target, &branch)?;

    // **Un build déjà en vol EST le déploiement de cette branche.** « Je
    // surveille main » ne veut pas dire « j'ignore celui qui tourne pour
    // attendre le suivant » : c'est celui-là qu'on regarde. Et c'est le cas
    // normal, puisqu'on arme juste après un push — le temps de le dire, le
    // fournisseur a déjà pris le travail.
    let running = seen.as_ref().filter(|d| !settled(&d.state)).cloned();
    // Le repère, sinon : est « le prochain » celui qui ne lui ressemble pas.
    let baseline = seen.map(|d| d.id);

    let watch = Watch {
        project: project_id.to_string(),
        target: target.id.clone(),
        name: target.name.clone(),
        branch: branch.clone(),
        conversation: conversation.to_string(),
        deployment: running.as_ref().map(|d| d.id.clone()).unwrap_or_default(),
        outcome: String::new(),
        url: running.as_ref().map(|d| d.url.clone()).unwrap_or_default(),
        since: now_ms(),
    };
    let key = watch_key(project_id, &target.id, &branch);
    held(&watches()).insert(key.clone(), watch.clone());
    let _ = app.emit("deploys://watch", &watch);

    let app = app.clone();
    let project_id = project_id.to_string();
    let stamp = watch.since;
    let mut following = running.map(|d| d.id);
    std::thread::spawn(move || {
        let start = Instant::now();
        let mut fails = 0u32;

        loop {
            std::thread::sleep(BEAT);

            // Remplacé depuis : ce guet-ci n'a plus rien à dire, et surtout pas
            // sur une branche que quelqu'un d'autre suit maintenant.
            if held(&watches()).get(&key).map(|w| w.since) != Some(stamp) {
                return;
            }

            let got = match latest(&app, &project_id, &target, &branch) {
                Ok(v) => {
                    fails = 0;
                    v
                }
                // **Une panne ne tue pas le guet, une panne qui dure si.** Un
                // réseau qui hoquette se rattrape au battement suivant ; une clé
                // révoquée, jamais — et se taire vingt minutes serait alors le
                // pire des deux, puisqu'on aurait promis de prévenir.
                Err(e) => {
                    fails += 1;
                    if fails >= GIVE_UP {
                        settle(&app, &key, "unreachable", None, Some(e));
                        return;
                    }
                    continue;
                }
            };

            // Rien encore, ou rien de neuf : on attend, dans la limite du délai.
            let fresh =
                got.filter(|d| concerns(following.as_deref(), baseline.as_deref(), &d.id));
            let Some(d) = fresh else {
                // **Deux silences, et les confondre enverrait chercher au mauvais
                // endroit.** Tant qu'on n'a rien adopté, ne rien voir veut dire
                // que rien n'est parti — la branche n'est peut-être pas
                // connectée. Une fois qu'on suit, ne plus rien voir n'est pas
                // ça : c'est un déploiement qui a disparu de la liste, et
                // annoncer « rien n'est parti » serait faux.
                let watching = following.is_some();
                let deadline = if watching { BUILD_MAX } else { APPEAR_MAX };
                if start.elapsed() >= deadline {
                    settle(&app, &key, if watching { "timeout" } else { "none" }, None, None);
                    return;
                }
                continue;
            };

            // Un identifiant qui change alors qu'on suivait déjà veut dire qu'un
            // push plus récent a supplanté le nôtre. C'est lui, désormais, la
            // question qu'on pose : personne n'attend le verdict d'un build que
            // le suivant a déjà rendu caduc.
            if following.as_deref() != Some(d.id.as_str()) {
                following = Some(d.id.clone());
                note(&key, &d);
            }

            if settled(&d.state) {
                let detail = if d.state == "error" {
                    tail(&app, &project_id, &target, &d.id)
                } else {
                    None
                };
                settle(&app, &key, &d.state, Some(&d), detail);
                return;
            }

            if start.elapsed() >= BUILD_MAX {
                settle(&app, &key, "timeout", Some(&d), None);
                return;
            }
        }
    });

    Ok(watch)
}

/// Ce que la situation et l'écran doivent dire : les guets en cours, puis les
/// derniers verdicts rendus.
///
/// Les terminés y sont, et c'est le point : un verdict tombé alors qu'aucun
/// tour n'était ouvert n'a réveillé personne, et c'est ici qu'il se rattrape.
pub fn recent(project_id: &str) -> Vec<Watch> {
    const DONE_MAX: usize = 3;
    let all = held(&watches());
    let mine = || all.values().filter(|w| w.project == project_id);

    let mut live: Vec<Watch> = mine().filter(|w| w.outcome.is_empty()).cloned().collect();
    let mut done: Vec<Watch> = mine().filter(|w| !w.outcome.is_empty()).cloned().collect();
    live.sort_by(|a, b| b.since.cmp(&a.since));
    done.sort_by(|a, b| b.since.cmp(&a.since));
    done.truncate(DONE_MAX);
    live.extend(done);
    live
}

#[tauri::command]
pub fn deploys_watching(project_id: String) -> Vec<Watch> {
    recent(&project_id)
}

/// Le journal d'un déploiement, **sans avoir à nommer sa cible**.
///
/// L'écran sait toujours de quelle cible vient la ligne qu'on clique ; un agent
/// qui a lu un identifiant dans une nouvelle, non — et le lui faire deviner
/// reviendrait à lui faire lister les cibles pour rien. On essaie donc celles du
/// projet dans l'ordre, et on rend la première qui répond.
pub fn log_of(
    app: &AppHandle,
    store: &SharedStore,
    project_id: &str,
    deployment_id: &str,
    target_id: Option<&str>,
) -> Result<String, String> {
    let targets = load(store, project_id);
    let mut tried: Vec<&Target> = targets.iter().collect();
    if let Some(want) = target_id {
        tried.retain(|t| t.id == want);
        if tried.is_empty() {
            return Err(format!("cible inconnue : {want}"));
        }
    }
    if tried.is_empty() {
        return Err("ce projet ne suit aucune cible de déploiement".into());
    }

    let mut last = String::new();
    for t in tried {
        match with_token(app, project_id, t, |token| vercel::log(token, t, deployment_id)) {
            Ok(v) => return Ok(v),
            Err(e) => last = e,
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::{concerns, settled};

    /// Le repère pris à l'armement. C'est le cas normal juste après un push :
    /// le fournisseur n'a pas encore ouvert le build, et le dernier qu'on voit
    /// est celui d'avant.
    #[test]
    fn le_deploiement_deja_la_ne_passe_pas_pour_le_prochain() {
        assert!(!concerns(None, Some("dpl_vieux"), "dpl_vieux"));
        assert!(concerns(None, Some("dpl_vieux"), "dpl_neuf"));
    }

    /// Une branche jamais déployée n'a pas de repère : le premier venu est bien
    /// celui qu'on attendait.
    #[test]
    fn sans_repere_le_premier_venu_est_le_bon() {
        assert!(concerns(None, None, "dpl_premier"));
    }

    /// **Armé sur un build déjà en vol** : repère et suivi valent le même
    /// identifiant. Sans la première clause, le battement suivant reprendrait
    /// notre propre déploiement pour le repère et l'on attendrait un « prochain »
    /// qui ne viendra jamais.
    #[test]
    fn un_build_deja_en_vol_reste_celui_qu_on_suit() {
        assert!(concerns(Some("dpl_encours"), Some("dpl_encours"), "dpl_encours"));
    }

    /// Un push plus récent supplante : c'est lui la question, désormais.
    #[test]
    fn un_push_plus_recent_prend_la_place() {
        assert!(concerns(Some("dpl_neuf"), Some("dpl_vieux"), "dpl_plus_neuf"));
    }

    /// Et l'on ne rend un verdict que sur un état dont on ne bougera plus : un
    /// `building` annoncé comme un résultat serait le pire des deux.
    #[test]
    fn seuls_les_etats_definitifs_rendent_un_verdict() {
        for s in ["ready", "error", "canceled"] {
            assert!(settled(s), "{s}");
        }
        for s in ["queued", "building", "initializing", ""] {
            assert!(!settled(s), "{s}");
        }
    }
}

// -------------------------------------------------------------------- vercel

mod vercel {
    use super::{Choice, Deployment, Target};
    use serde_json::Value;
    use std::time::Duration;

    fn agent() -> ureq::Agent {
        // `http_status_as_error(false)` : même leçon que `voice.rs` — un 4xx
        // en erreur nue perd le corps, et le corps est ce qui dit pourquoi
        // (jeton invalide, projet inconnu, quota).
        ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build()
            .into()
    }

    fn get(token: &str, url: &str) -> Result<Value, String> {
        let mut resp = agent()
            .get(url)
            .header("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(|e| format!("appel impossible : {e}"))?;

        let status = resp.status();
        let text = resp
            .body_mut()
            .read_to_string()
            .map_err(|e| format!("réponse illisible : {e}"))?;

        if !status.is_success() {
            // Vercel répond `{"error":{"message":"…"}}` : cette phrase-là vaut
            // mieux qu'un code nu.
            let said = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| {
                    v.pointer("/error/message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            return Err(if said.is_empty() {
                format!("Vercel a répondu {status}")
            } else {
                format!("Vercel a répondu {status} : {said}")
            });
        }

        serde_json::from_str(&text).map_err(|e| format!("réponse illisible : {e}"))
    }

    /// Le compte que cette clé ouvre. Sert d'étiquette — et de preuve que la
    /// clé marche, au moment où on la colle.
    pub fn whoami(token: &str) -> Result<String, String> {
        let parsed = get(token, "https://api.vercel.com/v2/user")?;
        let user = parsed.get("user").unwrap_or(&Value::Null);
        let label = ["username", "name", "email"]
            .iter()
            .find_map(|k| user.get(k).and_then(Value::as_str))
            .unwrap_or("")
            .trim()
            .to_string();
        if label.is_empty() {
            return Err("clé refusée par Vercel".into());
        }
        Ok(label)
    }

    /// Tous les projets que la clé voit : les personnels, puis ceux de chaque
    /// équipe. Un périmètre qui échoue n'éteint pas les autres — une clé
    /// d'équipe n'a souvent pas de compte personnel à montrer.
    pub fn projects(token: &str) -> Result<Vec<Choice>, String> {
        let mut scopes: Vec<(String, String)> = vec![(String::new(), String::new())];
        if let Ok(parsed) = get(token, "https://api.vercel.com/v2/teams?limit=40") {
            if let Some(teams) = parsed.get("teams").and_then(Value::as_array) {
                for t in teams {
                    let id = t.get("id").and_then(Value::as_str).unwrap_or("");
                    let name = t
                        .get("name")
                        .or_else(|| t.get("slug"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !id.is_empty() {
                        scopes.push((id.to_string(), name.to_string()));
                    }
                }
            }
        }

        // **Un projet, une ligne.** Le périmètre par défaut d'une clé d'équipe
        // liste les projets de l'équipe *sans* étiquette, puis l'appel
        // explicite les reliste avec : le même identifiant arrivait deux fois,
        // et cocher l'un cochait l'autre. On garde une seule entrée — celle
        // qui sait nommer son équipe.
        let mut order: Vec<String> = Vec::new();
        let mut by_id: std::collections::HashMap<String, Choice> =
            std::collections::HashMap::new();
        let mut last_err = String::new();
        for (team, team_name) in &scopes {
            let url = if team.is_empty() {
                "https://api.vercel.com/v9/projects?limit=100".to_string()
            } else {
                format!("https://api.vercel.com/v9/projects?limit=100&teamId={team}")
            };
            match get(token, &url) {
                Ok(parsed) => {
                    for p in parsed
                        .get("projects")
                        .and_then(Value::as_array)
                        .unwrap_or(&Vec::new())
                    {
                        let id = p.get("id").and_then(Value::as_str).unwrap_or("");
                        let name = p.get("name").and_then(Value::as_str).unwrap_or("");
                        if id.is_empty() {
                            continue;
                        }
                        let choice = Choice {
                            project: id.to_string(),
                            name: name.to_string(),
                            team: team.clone(),
                            team_name: team_name.clone(),
                        };
                        match by_id.get_mut(id) {
                            Some(existing) => {
                                if existing.team.is_empty() && !choice.team.is_empty() {
                                    *existing = choice;
                                }
                            }
                            None => {
                                order.push(id.to_string());
                                by_id.insert(id.to_string(), choice);
                            }
                        }
                    }
                }
                Err(e) => last_err = e,
            }
        }
        let out: Vec<Choice> = order.iter().filter_map(|id| by_id.remove(id)).collect();

        if out.is_empty() {
            return Err(if last_err.is_empty() {
                "cette clé ne voit aucun projet".into()
            } else {
                last_err
            });
        }
        Ok(out)
    }

    /// `&teamId=` quand la cible en porte une : sans elle, l'API cherche dans
    /// le compte personnel et répond « projet inconnu » pour un projet
    /// d'équipe parfaitement réel.
    fn team_suffix(target: &Target) -> String {
        if target.team.is_empty() {
            String::new()
        } else {
            format!("&teamId={}", target.team)
        }
    }

    /// Le vocabulaire de Vercel, ramené au nôtre. `INITIALIZING` est un
    /// `building` : la nuance interne du fournisseur n'aide personne ici.
    fn state_of(raw: &str) -> String {
        match raw {
            "QUEUED" => "queued",
            "INITIALIZING" | "BUILDING" => "building",
            "READY" => "ready",
            "ERROR" => "error",
            "CANCELED" => "canceled",
            other => return other.to_lowercase(),
        }
        .to_string()
    }

    /// La première clé servie : Vercel préfixe ses métadonnées git du nom de
    /// la forge (`githubCommitRef`, `gitlabCommitRef`…), et le projet peut
    /// vivre sur n'importe laquelle.
    fn meta_str(meta: &Value, suffix: &str) -> String {
        for forge in ["github", "gitlab", "bitbucket"] {
            if let Some(s) = meta.get(format!("{forge}{suffix}")).and_then(Value::as_str) {
                return s.to_string();
            }
        }
        String::new()
    }

    /// Un nom de branche dans une URL : `feature/x` doit passer entier.
    fn q(s: &str) -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    (b as char).to_string()
                }
                _ => format!("%{b:02X}"),
            })
            .collect()
    }

    /// **Le dernier, et rien d'autre.** Le panneau répond à « où en est cette
    /// branche ? », pas à « que s'est-il passé ? » — l'historique, c'est le
    /// tableau de bord du fournisseur qui l'a déjà.
    ///
    /// Une requête `limit=1` par branche, filtrée par les métadonnées git —
    /// la seule façon d'avoir *vraiment* le dernier d'une branche calme, que
    /// trente déploiements d'une autre auraient poussée hors de toute page.
    /// Le préfixe de forge est essayé dans l'ordre ; on s'arrête au premier
    /// qui répond.
    pub fn fetch(token: &str, target: &Target) -> Result<Vec<Deployment>, String> {
        if target.branches.is_empty() {
            return query(token, target, "&limit=1");
        }
        let mut out = Vec::new();
        for branch in &target.branches {
            for forge in ["github", "gitlab", "bitbucket"] {
                let mut found = query(
                    token,
                    target,
                    &format!("&limit=1&meta-{forge}CommitRef={}", q(branch)),
                )?;
                if !found.is_empty() {
                    out.append(&mut found);
                    break;
                }
            }
        }
        Ok(out)
    }

    /// Les branches vues dans les derniers déploiements, la plus fraîche en
    /// tête, sans doublon.
    pub fn branches(token: &str, project: &str, team: &str) -> Result<Vec<String>, String> {
        let suffix = if team.is_empty() {
            String::new()
        } else {
            format!("&teamId={team}")
        };
        let url = format!(
            "https://api.vercel.com/v6/deployments?projectId={project}&limit=30{suffix}"
        );
        let parsed = get(token, &url)?;
        let rows = parsed
            .get("deployments")
            .and_then(Value::as_array)
            .ok_or("réponse sans liste de déploiements")?;

        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for d in rows {
            let meta = d.get("meta").cloned().unwrap_or(Value::Null);
            let branch = meta_str(&meta, "CommitRef");
            if !branch.is_empty() && seen.insert(branch.clone()) {
                out.push(branch);
            }
        }
        Ok(out)
    }

    fn query(token: &str, target: &Target, extra: &str) -> Result<Vec<Deployment>, String> {
        let url = format!(
            "https://api.vercel.com/v6/deployments?projectId={}{}{}",
            target.project,
            team_suffix(target),
            extra
        );
        let parsed = get(token, &url)?;

        let rows = parsed
            .get("deployments")
            .and_then(Value::as_array)
            .ok_or("réponse sans liste de déploiements")?;

        Ok(rows
            .iter()
            .map(|d| {
                let meta = d.get("meta").cloned().unwrap_or(Value::Null);
                let host = d.get("url").and_then(Value::as_str).unwrap_or_default();
                Deployment {
                    id: d
                        .get("uid")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    target: target.id.clone(),
                    state: state_of(
                        d.get("readyState")
                            .or_else(|| d.get("state"))
                            .and_then(Value::as_str)
                            .unwrap_or(""),
                    ),
                    // `target` vaut `production` ou manque : tout le reste est
                    // une préversion.
                    env: match d.get("target").and_then(Value::as_str) {
                        Some("production") => "production".into(),
                        _ => "preview".into(),
                    },
                    branch: meta_str(&meta, "CommitRef"),
                    commit: meta_str(&meta, "CommitSha"),
                    message: meta_str(&meta, "CommitMessage"),
                    url: if host.is_empty() {
                        String::new()
                    } else {
                        format!("https://{host}")
                    },
                    created: d.get("created").and_then(Value::as_i64).unwrap_or(0),
                }
            })
            .collect())
    }

    /// Au-delà, on coupe **le début** : dans un journal de build, la cause est
    /// à la fin — c'est la partie qu'un agent doit lire.
    const LOG_MAX: usize = 20_000;

    pub fn log(token: &str, target: &Target, deployment_id: &str) -> Result<String, String> {
        let url = format!(
            "https://api.vercel.com/v3/deployments/{}/events?builds=1&limit=500{}",
            deployment_id,
            team_suffix(target)
        );
        let parsed = get(token, &url)?;

        let events = parsed.as_array().ok_or("réponse sans événements")?;
        let mut out = String::new();
        for e in events {
            let text = e
                .pointer("/payload/text")
                .or_else(|| e.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !text.is_empty() {
                out.push_str(text);
                out.push('\n');
            }
        }
        if out.trim().is_empty() {
            return Err("journal vide — le build n'a peut-être rien écrit".into());
        }
        if out.len() > LOG_MAX {
            let mut cut = out.len() - LOG_MAX;
            while cut < out.len() && !out.is_char_boundary(cut) {
                cut += 1;
            }
            out = format!("[…début du journal coupé]\n{}", &out[cut..]);
        }
        Ok(out)
    }
}
