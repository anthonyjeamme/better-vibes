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
//! - **les clés** (registre `deploy-keys.json` dans le dossier de config de
//!   l'application, valeurs au coffre) : hors du dépôt, parce qu'une clé n'est
//!   pas du travail — mais **rangées par projet**, parce que c'est le projet
//!   qui décide de quels comptes il dépend. Elles ont d'abord été communes au
//!   poste, et ça s'est payé : une clé ajoutée pour un projet apparaissait
//!   dans les réglages de tous les autres, alors que l'écran qui la propose
//!   est celui d'un projet. Le registre est donc une table `projet → clés` ;
//! - **le lien entre les deux** : nulle part. Une cible ne nomme pas sa clé —
//!   on essaie celles du projet, et on retient celle qui répond. Une cible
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

use serde::{Deserialize, Serialize};
use tauri::Manager;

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

fn load(store: &SharedStore, project_id: &str) -> Vec<Target> {
    path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Vec<Target>>(&raw).ok())
        .unwrap_or_default()
}

// -------------------------------------------------------------------- clés

/// Le registre : quel projet dispose de quelles clés.
///
/// Une table et pas une liste plate à champ `projectId` : la question posée
/// est toujours « les clés de *ce* projet », jamais « toutes les clés ». Le
/// fichier d'avant était un tableau — il ne se relit pas en table, et c'est
/// très bien : les clés du poste n'avaient aucun projet à qui appartenir.
type Registry = HashMap<String, Vec<Key>>;

fn keys_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join(KEYS_FILE))
}

fn keys_load(app: &tauri::AppHandle) -> Registry {
    let Some(p) = keys_path(app) else {
        return Registry::default();
    };
    let Ok(raw) = std::fs::read_to_string(&p) else {
        return Registry::default();
    };
    if let Ok(reg) = serde_json::from_str::<Registry>(&raw) {
        return reg;
    }

    /* Le fichier d'avant : une liste plate, les clés du poste.
     *
     * Elles sont perdues, et il n'y a pas mieux à faire — une clé commune à
     * tout le poste n'appartenait à aucun projet, la ranger dans l'un d'eux
     * serait un tirage au sort. Ce qu'on **doit** faire, en revanche, c'est
     * retirer leurs valeurs du coffre : ce sont des jetons vivants, et plus
     * une ligne de code ne sait les nommer. Abandonnés là, ils y resteraient
     * pour toujours.
     *
     * Le fichier est réécrit dans la foulée, vide : c'est ce qui fait de ce
     * passage un aller simple plutôt qu'un effet de bord à chaque lecture. */
    if let Ok(old) = serde_json::from_str::<Vec<Key>>(&raw) {
        for k in &old {
            if let Ok(entry) = keyring::Entry::new("better-vibes", &format!("deploys/{}", k.id)) {
                let _ = entry.delete_credential();
            }
        }
        log::info!(
            "[deploys] {} clé(s) du poste retirées : les clés sont désormais par projet, \
             elles sont à recoller dans les réglages de chacun.",
            old.len()
        );
        let _ = crate::fsx::write_atomic(&p, "{}".to_string());
    }
    Registry::default()
}

fn keys_of(app: &tauri::AppHandle, project_id: &str) -> Vec<Key> {
    keys_load(app).remove(project_id).unwrap_or_default()
}

fn keys_save(app: &tauri::AppHandle, reg: &Registry) -> Result<(), String> {
    let p = keys_path(app).ok_or("config folder not found")?;
    let body = serde_json::to_string_pretty(reg).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&p, body).map_err(|e| format!("cannot write: {e}"))
}

/// La valeur, au coffre — sous le projet, comme tout ce que garde
/// `secrets.rs` : `{projet}/{nom}`. Un projet oublié emporte ainsi ses clés
/// dans un préfixe qu'on sait nommer, au lieu de les laisser en vrac.
fn token_entry(project_id: &str, key_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("better-vibes", &format!("{project_id}/deploys/{key_id}"))
        .map_err(|e| format!("coffre indisponible : {e}"))
}

fn token_read(project_id: &str, key_id: &str) -> Result<String, String> {
    Ok(token_entry(project_id, key_id)?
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

/// Les clés du projet pour ce fournisseur, celle qui a déjà répondu en tête.
fn keys_for(app: &tauri::AppHandle, project_id: &str, target: &Target) -> Vec<Key> {
    let mut keys: Vec<Key> = keys_of(app, project_id)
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
        return Err("aucune clé pour ce projet — ajoute-en une dans ses réglages".into());
    }
    let mut last = String::new();
    for key in &keys {
        let token = match token_read(project_id, &key.id) {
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
pub fn deploy_keys_list(app: tauri::AppHandle, project_id: String) -> Vec<Key> {
    keys_of(&app, &project_id)
}

/// Ajoute une clé au projet. Le nom est libre, le compte est lu chez le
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
    project_id: String,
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

        let mut reg = keys_load(&app);
        let list = reg.entry(project_id.clone()).or_default();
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
        token_entry(&project_id, &id)?
            .set_password(&token)
            .map_err(|e| format!("cannot write to the vault: {e}"))?;
        list.push(Key {
            id,
            provider,
            label: if label.is_empty() { account.clone() } else { label },
            account,
        });
        let out = list.clone();
        keys_save(&app, &reg)?;
        Ok(out)
    })
    .await
    .map_err(|e| format!("ajout interrompu : {e}"))?
}

#[tauri::command]
pub fn deploy_key_remove(
    app: tauri::AppHandle,
    project_id: String,
    id: String,
) -> Result<Vec<Key>, String> {
    if let Ok(entry) = token_entry(&project_id, &id) {
        let _ = entry.delete_credential();
    }
    let mut reg = keys_load(&app);
    let list: Vec<Key> = reg
        .remove(&project_id)
        .unwrap_or_default()
        .into_iter()
        .filter(|k| k.id != id)
        .collect();
    // Un projet sans clé sort de la table plutôt que d'y rester en liste vide :
    // le fichier ne garde alors que ceux qui ont quelque chose à dire.
    if !list.is_empty() {
        reg.insert(project_id, list.clone());
    }
    keys_save(&app, &reg)?;
    Ok(list)
}

/// Tout ce qu'une clé donne à voir : ses équipes, leurs projets, les siens.
/// C'est la liste dans laquelle on **choisit** — le contraire d'un champ
/// `projectId` à recopier.
#[tauri::command]
pub async fn deploy_projects(project_id: String, key_id: String) -> Result<Vec<Choice>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let token = token_read(&project_id, &key_id)?;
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
    project_id: String,
    key_id: String,
    project: String,
    team: String,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let token = token_read(&project_id, &key_id)?;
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
