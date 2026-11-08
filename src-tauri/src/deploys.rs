//! Les déploiements du projet — ce qui se livre, vu depuis le poste.
//!
//! **Pas un service.** Un service est un processus local : un port, un verrou,
//! un start/stop. Un déploiement est un état **distant**, qu'on lit — le geste
//! de livraison reste `git push`, l'application regarde ce qu'il en advient.
//! D'où un module à part, sur le modèle de `bookmarks.rs`, plutôt qu'une entrée
//! de plus dans `services.json` avec un bouton « démarrer » qui ne voudrait
//! rien dire.
//!
//! Un seul geste fait exception : **relancer** le dernier déploiement
//! ([`deploy_redeploy`]). Il ne livre rien de neuf — même code — mais c'est le
//! seul moyen de faire prendre à un service une variable changée chez le
//! fournisseur, puisqu'aucun commit n'est là pour la porter.
//!
//! Trois choses vivent à trois endroits, et la frontière est le sujet :
//!
//! - **la cible** (`.better-vibes/deploys.json`, dans le dépôt, §6) : où ce
//!   projet se livre est du travail partagé — qui clone sait où regarder ;
//! - **les clés** (`deploy-keys.json` dans le dossier de config de
//!   l'application, valeurs au coffre) : hors du dépôt, parce qu'une clé n'est
//!   pas du travail — et **communes au poste**, parce qu'un jeton ouvre un
//!   *compte*, pas un projet. Ce qui appartient au projet, c'est la **cible** ;
//!   la clé appartient à la personne, donc aux préférences ;
//! - **le lien entre les deux** : nulle part. Une cible ne nomme pas sa clé —
//!   on essaie celles du poste, et on retient celle qui répond. Une cible
//!   survit donc au remplacement d'une clé sans qu'on ait rien à retoucher.
//!
//! On ne demande à l'humain que ce que lui seul sait : sa clé. Le reste — le
//! projet, ce qu'on y suit — se **choisit** dans une liste que le fournisseur
//! fournit, il ne se recopie pas depuis un écran de réglages.
//!
//! Les appels sortent d'ici, côté Rust : la clé ne traverse jamais la webview,
//! et la CSP n'aura pas besoin d'une exception par fournisseur.
//!
//!
//! ## Deux niveaux, et c'est tout ce que les fournisseurs ont en commun
//!
//! Ce module a d'abord été écrit pour Vercel seul, et il en portait la forme :
//! une cible était un projet, et l'on y suivait **des branches**. Railway a
//! montré ce que cette forme avait de particulier — chez lui la branche n'est
//! pas un axe de requête, c'est une propriété du *service*, et ce qui se
//! déploie tient en trois identifiants (projet, service, environnement) là où
//! Vercel en demande deux.
//!
//! Ce que les deux ont vraiment en commun est plus pauvre, et donc plus solide :
//!
//! 1. une clé voit des **projets** ([`Choice`]) ;
//! 2. un projet contient des **flux** ([`Stream`]) — une branche chez Vercel,
//!    un service × environnement chez Railway ;
//! 3. un flux a un **dernier déploiement**, et c'est la seule question qu'on
//!    pose.
//!
//! D'où [`Target`] : **une cible est un flux, un seul**. Suivre deux branches
//! d'un même projet fait deux cibles, pas une cible à deux branches. Tout ce
//! qui était indexé par `(cible, branche)` — le guet, sa clé, l'écran, l'outil
//! de l'agent — l'est par la cible seule.
//!
//! Ce qui identifie un flux **chez le fournisseur** reste opaque
//! ([`Target::stream`]) : celui qui l'a écrit est le seul à le relire. C'est ce
//! qui permet à Railway d'y ranger trois choses et à Vercel une, sans que
//! `Target` gagne un champ par fournisseur.
//!
//! La frontière est le trait [`Provider`] et la fonction [`of`] : un troisième
//! fournisseur est une implémentation de plus, et rien d'autre à toucher.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::held::held;
use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "deploys.json";
const KEYS_FILE: &str = "deploy-keys.json";

/// Une cible : « ce projet livre ça, là ».
///
/// **Un flux, un seul.** Le panneau montre une ligne par cible, le guetteur en
/// suit une par cible, et l'agent en nomme une. Suivre `main` et `dev` du même
/// projet fait deux cibles — c'est plus de lignes dans le fichier, et une
/// question de moins partout ailleurs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    /// Tirée par l'interface à la création, stable ensuite.
    pub id: String,
    /// `vercel` · `railway`.
    pub provider: String,
    /// Ce que l'humain lit dans le panneau, flux compris : « better-vibes ·
    /// main », « api · production ». Vient du fournisseur, puisqu'on l'y a
    /// choisi.
    pub name: String,
    /// L'équipe, le workspace — ce qui contient le projet quand il n'est pas
    /// personnel. Vide sinon.
    ///
    /// `alias = "team"` : c'est le nom qu'il portait quand Vercel était seul.
    /// Le relire coûte une ligne ; le perdre casserait toutes les cibles
    /// d'équipe, qui répondent « projet inconnu » sans leur portée.
    #[serde(default, alias = "team")]
    pub scope: String,
    /// L'identifiant du projet **chez le fournisseur**.
    #[serde(default)]
    pub project: String,
    /// Le flux suivi, **tel que son fournisseur l'écrit** — opaque ici, et
    /// relu par lui seul (voir [`Provider`]). Vide : le dernier déploiement du
    /// projet, quel qu'il soit.
    #[serde(default)]
    pub stream: String,

    /// **Rampe à sens unique**, lue et jamais réécrite.
    ///
    /// Les cibles d'avant portaient une liste de branches. `load` les éclate en
    /// une cible par branche ; `skip_serializing` fait que le fichier se
    /// répare tout seul à la première écriture du panneau.
    #[serde(default, skip_serializing)]
    pub branches: Vec<String>,
}

/// Une clé du poste : son étiquette, jamais sa valeur.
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
    /// Le projet (de better-vibes) auquel elle est **réservée**. Vide : commune
    /// au poste, essayée pour tous.
    ///
    /// Commune reste le cas normal — un jeton de compte ouvre plusieurs dépôts,
    /// et le recoller projet par projet est la corvée qui a fait quitter le
    /// projet aux clés. Mais certaines n'ouvrent *que* ce projet-là : un jeton
    /// de projet Railway, un compte qu'on n'utilise que pour un client. Celles-là
    /// n'ont rien à faire dans les autres projets — ni dans leur liste de choix,
    /// ni dans les essais du guet.
    ///
    /// Rangé ici, hors du dépôt, comme le reste de la clé : dire qu'une clé
    /// existe pour ce projet en dit déjà trop pour être versionné.
    #[serde(default)]
    pub project: String,
}

/// Un projet proposé au choix, chez le fournisseur. Le premier des deux
/// niveaux : on le coche, puis on choisit ses flux.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub provider: String,
    pub project: String,
    pub name: String,
    /// L'équipe ou le workspace qui le contient. Vide pour le compte personnel.
    #[serde(default)]
    pub scope: String,
    /// Son nom, pour lire la liste.
    #[serde(default)]
    pub scope_name: String,
}

/// Ce qu'on peut suivre dans un projet. Le second niveau.
///
/// Une branche chez Vercel, un service × environnement chez Railway — et l'un
/// comme l'autre se cochent de la même façon.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stream {
    /// Ce qui atterrit dans [`Target::stream`] : opaque, écrit et relu par le
    /// seul fournisseur qui le comprend.
    pub id: String,
    /// Ce que l'humain coche.
    pub name: String,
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
    /// **Lu, jamais interrogé.** La branche ne sert plus à désigner quoi que ce
    /// soit — c'est la cible qui le fait — mais elle reste ce qui date une
    /// livraison à l'œil.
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

// ---------------------------------------------------------------- fournisseurs

/// Ce que rend une clé qu'on vient de coller : le compte qu'elle ouvre, et le
/// jeton **tel qu'il faut le ranger**.
///
/// Le plus souvent, c'est celui qu'on a collé. Mais un même fournisseur peut
/// émettre des jetons de sortes différentes qui ne se présentent pas pareil —
/// chez Railway, un jeton de projet ne passe pas par l'en-tête d'un jeton de
/// compte — et rien dans leur forme ne permet de les distinguer après coup. La
/// sorte se découvre une fois, à l'ajout, en essayant ; le fournisseur l'inscrit
/// alors dans ce qu'on range, et c'est lui seul qui le relira. Même principe que
/// [`Target::stream`].
pub struct Opened {
    pub account: String,
    pub token: String,
}

/// Ce qu'un fournisseur doit savoir faire, et rien de plus.
///
/// Cinq questions et un geste, dont aucun ne suppose comment il range ses
/// affaires. Tout ce qui lui est propre — REST ou GraphQL, deux identifiants ou trois, une
/// branche ou un service — tient derrière, et notamment dans le contenu de
/// [`Target::stream`], qu'il est **seul** à écrire et à relire.
trait Provider: Sync {
    /// Le nom sous lequel il est rangé dans les fichiers.
    fn id(&self) -> &'static str;

    /// Ce qu'une clé ouvre. Sert d'étiquette — et de preuve que la clé marche,
    /// au moment où on la colle.
    fn open(&self, token: &str) -> Result<Opened, String>;

    /// Les projets que cette clé voit.
    fn choices(&self, token: &str) -> Result<Vec<Choice>, String>;

    /// Ce qu'on peut suivre dans l'un d'eux.
    fn streams(&self, token: &str, choice: &Choice) -> Result<Vec<Stream>, String>;

    /// Le dernier déploiement d'une cible, ou rien si elle n'en a jamais eu.
    fn latest(&self, token: &str, target: &Target) -> Result<Option<Deployment>, String>;

    /// Le journal de build d'un déploiement.
    fn log(&self, token: &str, target: &Target, deployment: &str) -> Result<String, String>;

    /// Relance ce déploiement, **avec la configuration d'aujourd'hui** : le
    /// même code, les variables telles qu'elles sont maintenant. C'est tout
    /// l'intérêt — une variable changée chez le fournisseur (ou poussée par
    /// un coffre comme Infisical) n'atteint un service qu'au déploiement
    /// suivant, et il n'y a pas de commit à pousser pour le provoquer.
    fn redeploy(&self, token: &str, target: &Target, deployment: &Deployment) -> Result<(), String>;
}

/// La seule frontière. Un troisième fournisseur s'ajoute ici et nulle part
/// ailleurs.
fn of(provider: &str) -> Result<&'static dyn Provider, String> {
    match provider {
        "vercel" => Ok(&vercel::Vercel),
        "railway" => Ok(&railway::Railway),
        other => Err(format!("fournisseur inconnu : {other}")),
    }
}

/// Le client HTTP, commun aux fournisseurs — c'est la seule chose qu'ils
/// partagent vraiment.
///
/// `http_status_as_error(false)` : même leçon que `voice.rs` — un 4xx en erreur
/// nue perd le corps, et le corps est ce qui dit pourquoi (jeton invalide,
/// projet inconnu, quota).
fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .build()
        .into()
}

/// Au-delà, on coupe **le début** : dans un journal de build, la cause est à la
/// fin — c'est la partie qu'un agent doit lire.
const LOG_MAX: usize = 20_000;

/// Coupe par le début, sur une frontière de caractère.
fn clip(mut out: String, max: usize, said: &str) -> String {
    if out.len() <= max {
        return out;
    }
    let mut cut = out.len() - max;
    while cut < out.len() && !out.is_char_boundary(cut) {
        cut += 1;
    }
    out = format!("{said}\n{}", &out[cut..]);
    out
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
    let list = path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Vec<Target>>(&raw).ok())
        .unwrap_or_default();
    expand(list)
}

/// Une cible par flux, y compris pour celles écrites du temps où une cible
/// portait une liste de branches.
///
/// Rien n'est réécrit ici : c'est une lecture, elle doit rester sans effet. Le
/// fichier se range à la première écriture du panneau, parce que `branches` ne
/// se sérialise plus.
fn expand(list: Vec<Target>) -> Vec<Target> {
    let mut out = Vec::new();
    for t in list {
        if t.branches.is_empty() {
            out.push(Target {
                branches: Vec::new(),
                ..t
            });
            continue;
        }
        // Les identifiants dérivent de l'ancien, et sont donc **stables** d'une
        // lecture à l'autre : le guet et l'écran les gardent comme clés, un
        // tirage au sort les ferait changer à chaque relecture du fichier.
        for (i, branch) in t.branches.iter().enumerate() {
            out.push(Target {
                id: format!("{}~{i}", t.id),
                name: format!("{} · {branch}", t.name),
                stream: branch.clone(),
                branches: Vec::new(),
                ..t.clone()
            });
        }
    }
    out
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

/// Une clé vaut-elle pour ce projet ? Commune, ou réservée à lui.
fn serves(key: &Key, project_id: &str) -> bool {
    key.project.is_empty() || key.project == project_id
}

/// Les clés du poste qui valent pour ce projet, les siennes d'abord.
///
/// Les siennes d'abord : une clé qu'on a pris la peine de réserver à un projet
/// est celle qu'on veut qu'il utilise — essayer d'abord un compte commun qui
/// répondrait aussi ferait lire la cible avec le mauvais jeton.
fn applicable(app: &tauri::AppHandle, project_id: &str) -> Vec<Key> {
    let mut keys: Vec<Key> = keys_load(app)
        .into_iter()
        .filter(|k| serves(k, project_id))
        .collect();
    keys.sort_by_key(|k| k.project.is_empty());
    keys
}

/// Les clés du fournisseur, celle qui a déjà répondu pour cette cible en tête.
fn keys_for(app: &tauri::AppHandle, project_id: &str, target: &Target) -> Vec<Key> {
    let mut keys: Vec<Key> = applicable(app, project_id)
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
        return Err("aucune clé de déploiement pour ce fournisseur — ajoute-en une dans les préférences, ou dans les options du projet".into());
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
                held(&worked()).insert(format!("{project_id}:{}", target.id), key.id.clone());
                return Ok(v);
            }
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// La clé et le fournisseur derrière un identifiant de clé — ce que les
/// commandes du choix ont besoin de savoir avant d'appeler quoi que ce soit.
fn keyed(
    app: &tauri::AppHandle,
    key_id: &str,
) -> Result<(String, &'static dyn Provider), String> {
    let key = keys_load(app)
        .into_iter()
        .find(|k| k.id == key_id)
        .ok_or("clé inconnue")?;
    Ok((token_read(&key.id)?, of(&key.provider)?))
}

// ------------------------------------------------------------------- commands

#[tauri::command(async)]
pub fn deploys_read(store: tauri::State<'_, SharedStore>, project_id: String) -> Vec<Target> {
    load(&store, &project_id)
}

#[tauri::command(async)]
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
            scope: t.scope.trim().to_string(),
            project: t.project.trim().to_string(),
            stream: t.stream.trim().to_string(),
            branches: Vec::new(),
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

/// Sans projet : toutes les clés du poste, réservées comprises — les
/// préférences les montrent toutes. Avec : celles qui valent pour lui, ce que
/// voient ses options et son panneau Déploiements.
#[tauri::command(async)]
pub fn deploy_keys_list(app: tauri::AppHandle, project_id: Option<String>) -> Vec<Key> {
    match project_id.filter(|p| !p.is_empty()) {
        Some(p) => applicable(&app, &p),
        None => keys_load(&app),
    }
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
///
/// `project_id` : la clé est réservée à ce projet — c'est ce que font ses
/// options. Absent, elle est commune, et c'est ce que font les préférences. La
/// liste rendue suit la même règle que `deploy_keys_list`, pour que chaque
/// écran retrouve ce qu'il montrait.
#[tauri::command]
pub async fn deploy_key_add(
    app: tauri::AppHandle,
    provider: String,
    label: String,
    token: String,
    project_id: Option<String>,
) -> Result<Vec<Key>, String> {
    let provider = provider.trim().to_lowercase();
    let token = token.trim().to_string();
    let label = label.trim().to_string();
    let project = project_id.unwrap_or_default().trim().to_string();
    if token.is_empty() {
        return Err("clé vide".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        // Le fournisseur peut réécrire le jeton : c'est sa façon de retenir
        // quelle *sorte* de jeton il a reconnue (voir `Opened`).
        let Opened { account, token } = of(&provider)?.open(&token)?;

        let mut list = keys_load(&app);
        // L'horloge à la milliseconde suffisait quand un doublon était écrasé.
        // Plus rien ne l'est : deux clés collées coup sur coup doivent porter
        // deux identifiants, sinon la seconde écrase la valeur de la première
        // au coffre.
        let mut id = format!(
            "{:x}",
            std::time::UNIX_EPOCH
                .elapsed()
                .map(|d| d.as_millis())
                .unwrap_or(0)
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
            label: if label.is_empty() {
                account.clone()
            } else {
                label
            },
            account,
            project: project.clone(),
        });
        keys_save(&app, &list)?;
        Ok(if project.is_empty() {
            list
        } else {
            list.into_iter().filter(|k| serves(k, &project)).collect()
        })
    })
    .await
    .map_err(|e| format!("ajout interrompu : {e}"))?
}

/// **`async`** : retirer une clé la retire du coffre, et le coffre est un
/// service du système. Une attente hors processus sur le fil de l'interface est
/// ce qui gèle l'application — voir le commentaire en tête de `secrets.rs`.
///
/// `project_id` ne choisit que la liste rendue, comme pour l'ajout.
#[tauri::command]
pub async fn deploy_key_remove(
    app: tauri::AppHandle,
    id: String,
    project_id: Option<String>,
) -> Result<Vec<Key>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(entry) = token_entry(&id) {
            let _ = entry.delete_credential();
        }
        let list: Vec<Key> = keys_load(&app).into_iter().filter(|k| k.id != id).collect();
        keys_save(&app, &list)?;
        Ok(match project_id.filter(|p| !p.is_empty()) {
            Some(p) => list.into_iter().filter(|k| serves(k, &p)).collect(),
            None => list,
        })
    })
    .await
    .map_err(|e| format!("retrait de la clé interrompu : {e}"))?
}

/// Les projets qu'une clé donne à voir. Le premier des deux niveaux du choix —
/// le contraire d'un champ `projectId` à recopier.
#[tauri::command]
pub async fn deploy_projects(app: tauri::AppHandle, key_id: String) -> Result<Vec<Choice>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (token, provider) = keyed(&app, &key_id)?;
        let mut list = provider.choices(&token)?;
        // Le fournisseur se nomme ici plutôt que dans chaque implémentation :
        // une `Choice` qui ne saurait pas d'où elle vient créerait une cible
        // que personne ne saurait relire.
        for c in &mut list {
            c.provider = provider.id().to_string();
        }
        Ok(list)
    })
    .await
    .map_err(|e| format!("lecture des projets interrompue : {e}"))?
}

/// Ce qu'on peut suivre dans un projet. Le second niveau.
///
/// Chez Vercel ce sont les branches vues dans les derniers déploiements — il
/// n'y a pas de « liste des branches » chez lui, une branche n'existe que par
/// ses déploiements, et c'est la bonne définition ici : une branche jamais
/// déployée n'a pas de « dernier » à suivre. Chez Railway ce sont les services,
/// croisés avec les environnements.
///
/// La clé est passée à part et n'est pas rangée dans la [`Choice`] : c'est
/// l'écran qui sait par quelle clé ce projet est apparu, et une clé qui
/// voyagerait dans une structure destinée au disque finirait par s'y écrire.
#[tauri::command]
pub async fn deploy_streams(
    app: tauri::AppHandle,
    key_id: String,
    choice: Choice,
) -> Result<Vec<Stream>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (token, provider) = keyed(&app, &key_id)?;
        provider.streams(&token, &choice)
    })
    .await
    .map_err(|e| format!("lecture des flux interrompue : {e}"))?
}

/// Lit les derniers déploiements de toutes les cibles.
///
/// **`async` obligatoire** : chaque cible est un aller-retour HTTP, et le
/// panneau interroge en arrivant — sur le thread principal, ouvrir un projet
/// gèlerait la fenêtre le temps que le fournisseur réponde.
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
                Ok(Some(d)) => list.push(d),
                Ok(None) => {}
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

    tauri::async_runtime::spawn_blocking(move || {
        let provider = of(&target.provider)?;
        with_token(&app, &project_id, &target, |token| {
            provider.log(token, &target, &deployment_id)
        })
    })
    .await
    .map_err(|e| format!("lecture du journal interrompue : {e}"))?
}

/// Relance le dernier déploiement d'une cible.
///
/// **Le dernier, relu ici, pas celui que l'écran montrait.** L'écran peut avoir
/// vingt secondes de retard ; relancer un déploiement qu'un push a remplacé
/// entre-temps remettrait en ligne l'ancien code. On relit, et c'est ce qu'on
/// vient de lire qui repart.
///
/// Un build déjà en cours n'est pas relancé : il prendra lui-même les variables
/// du moment, et en lancer un second ferait deux builds pour un.
#[tauri::command]
pub async fn deploy_redeploy(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    target_id: String,
) -> Result<(), String> {
    let target = load(&store, &project_id)
        .into_iter()
        .find(|t| t.id == target_id)
        .ok_or("cible inconnue")?;

    tauri::async_runtime::spawn_blocking(move || {
        let provider = of(&target.provider)?;
        with_token(&app, &project_id, &target, |token| {
            let last = provider
                .latest(token, &target)?
                .ok_or("aucun déploiement à relancer")?;
            if !settled(&last.state) {
                return Err("un déploiement est déjà en cours — il prendra les variables d'aujourd'hui".into());
            }
            provider.redeploy(token, &target, &last)
        })
    })
    .await
    .map_err(|e| format!("relance interrompue : {e}"))?
}

/// Le dernier déploiement d'une cible. Le seul chemin par lequel on interroge
/// un fournisseur pour lire un état.
fn fetch_target(
    app: &tauri::AppHandle,
    project_id: &str,
    target: &Target,
) -> Result<Option<Deployment>, String> {
    let provider = of(&target.provider)?;
    with_token(app, project_id, target, |token| {
        provider.latest(token, target)
    })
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
// y glisser un appel HTTP ferait payer un aller-retour au fournisseur à chaque
// message, et un fournisseur lent retarderait la conversation elle-même. Le
// guetteur sonde dans son fil à lui ; la situation ne fait que lire ce qu'il a
// laissé.

/// L'intervalle de sondage. Aucun de nos fournisseurs n'a de rappel qui nous
/// parvienne — on regarde, donc. Quinze secondes ne se voient pas à l'échelle
/// d'un build et ne pèsent rien à celle d'une API.
const BEAT: Duration = Duration::from_secs(15);

/// Combien de temps on attend qu'un déploiement **apparaisse**.
///
/// Passé ce délai on le dit, au lieu de se taire : un flux que le fournisseur
/// ne connaît pas ne produira jamais rien, et un guetteur muet laisserait
/// croire qu'on attend encore.
const APPEAR_MAX: Duration = Duration::from_secs(20 * 60);

/// Et combien de temps on suit un build une fois qu'il est parti.
const BUILD_MAX: Duration = Duration::from_secs(30 * 60);

/// Combien de pannes de suite avant de renoncer. Un réseau qui hoquette ne doit
/// pas tuer le guet ; une clé révoquée ne doit pas le faire tourner vingt
/// minutes pour rien.
const GIVE_UP: u32 = 5;

/// Ce qui part **dans le tour** quand un build casse.
///
/// La fin du journal, pas tout : les fournisseurs en gardent déjà 20 000 pour
/// qui le demande, mais une nouvelle qui s'invite au milieu d'un tour doit
/// tenir en quelques lignes. Le reste est à un appel de `deploy_log`.
const NEWS_MAX: usize = 2_000;

/// Une surveillance : « le prochain déploiement de cette cible ».
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watch {
    pub project: String,
    pub target: String,
    /// Le nom de la cible — flux compris, puisqu'une cible **est** un flux.
    /// C'est ce qui se lit dans la nouvelle, sans table de correspondance.
    pub name: String,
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

/// Les surveillances, par `projet:cible`.
///
/// Une par cible, donc bornée par construction — et ré-armer remplace au lieu
/// d'empiler. Elle meurt avec l'application, ce qui est exact : « le prochain
/// déploiement » est une question de maintenant, pas du travail à ranger dans
/// le dépôt.
fn watches() -> &'static Mutex<HashMap<String, Watch>> {
    static W: OnceLock<Mutex<HashMap<String, Watch>>> = OnceLock::new();
    W.get_or_init(Default::default)
}

fn watch_key(project_id: &str, target: &str) -> String {
    format!("{project_id}:{target}")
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

/// La fin du journal d'un build cassé, taillée pour un tour de conversation.
fn tail(app: &AppHandle, project_id: &str, target: &Target, id: &str) -> Option<String> {
    let provider = of(&target.provider).ok()?;
    let full = with_token(app, project_id, target, |token| {
        provider.log(token, target, id)
    })
    .ok()?;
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
            "deployment": done.deployment,
            "outcome": done.outcome,
            "url": done.url,
            "branch": found.map(|d| d.branch.clone()).unwrap_or_default(),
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
) -> Result<Watch, String> {
    let seen = fetch_target(app, project_id, &target)?;

    // **Un build déjà en vol EST le déploiement de cette cible.** « Je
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
        conversation: conversation.to_string(),
        deployment: running.as_ref().map(|d| d.id.clone()).unwrap_or_default(),
        outcome: String::new(),
        url: running.as_ref().map(|d| d.url.clone()).unwrap_or_default(),
        since: now_ms(),
    };
    let key = watch_key(project_id, &target.id);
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
            // sur une cible que quelqu'un d'autre suit maintenant.
            if held(&watches()).get(&key).map(|w| w.since) != Some(stamp) {
                return;
            }

            let got = match fetch_target(&app, &project_id, &target) {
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
            let fresh = got.filter(|d| concerns(following.as_deref(), baseline.as_deref(), &d.id));
            let Some(d) = fresh else {
                // **Deux silences, et les confondre enverrait chercher au mauvais
                // endroit.** Tant qu'on n'a rien adopté, ne rien voir veut dire
                // que rien n'est parti — le flux n'est peut-être pas connecté.
                // Une fois qu'on suit, ne plus rien voir n'est pas ça : c'est un
                // déploiement qui a disparu de la liste, et annoncer « rien n'est
                // parti » serait faux.
                let watching = following.is_some();
                let deadline = if watching { BUILD_MAX } else { APPEAR_MAX };
                if start.elapsed() >= deadline {
                    settle(
                        &app,
                        &key,
                        if watching { "timeout" } else { "none" },
                        None,
                        None,
                    );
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
        let Ok(provider) = of(&t.provider) else {
            last = format!("fournisseur inconnu : {}", t.provider);
            continue;
        };
        match with_token(app, project_id, t, |token| {
            provider.log(token, t, deployment_id)
        }) {
            Ok(v) => return Ok(v),
            Err(e) => last = e,
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Le repère pris à l'armement. C'est le cas normal juste après un push :
    /// le fournisseur n'a pas encore ouvert le build, et le dernier qu'on voit
    /// est celui d'avant.
    #[test]
    fn le_deploiement_deja_la_ne_passe_pas_pour_le_prochain() {
        assert!(!concerns(None, Some("dpl_vieux"), "dpl_vieux"));
        assert!(concerns(None, Some("dpl_vieux"), "dpl_neuf"));
    }

    /// Un flux jamais déployé n'a pas de repère : le premier venu est bien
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
        assert!(concerns(
            Some("dpl_encours"),
            Some("dpl_encours"),
            "dpl_encours"
        ));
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

    fn old(json: &str) -> Vec<Target> {
        expand(serde_json::from_str(json).expect("le fichier d'avant doit se lire"))
    }

    /// **La rampe.** Une cible d'avant portait `team` et une liste de branches ;
    /// elle doit ressortir en une cible par branche, sa portée intacte — sans
    /// quoi tout projet d'équipe répondrait « projet inconnu ».
    #[test]
    fn une_cible_d_avant_s_eclate_en_une_cible_par_branche() {
        let list = old(
            r#"[{"id":"a1","provider":"vercel","name":"boutique",
                 "project":"prj_1","team":"team_9","branches":["main","dev"]}]"#,
        );
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].stream, "main");
        assert_eq!(list[1].stream, "dev");
        assert_eq!(list[0].name, "boutique · main");
        assert!(list.iter().all(|t| t.scope == "team_9"));
        // Stables d'une lecture à l'autre : le guet et l'écran s'en servent de clé.
        assert_eq!(list[0].id, "a1~0");
        assert_ne!(list[0].id, list[1].id);
    }

    /// Sans branche, elle passe telle quelle — « le dernier, quel qu'il soit »
    /// est une cible parfaitement valable.
    #[test]
    fn une_cible_sans_branche_traverse_intacte() {
        let list = old(r#"[{"id":"b2","provider":"vercel","name":"site","project":"prj_2"}]"#);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "b2");
        assert!(list[0].stream.is_empty());
    }

    /// Et une cible neuve ne repasse pas par la rampe.
    #[test]
    fn une_cible_neuve_ne_bouge_pas() {
        let list = old(
            r#"[{"id":"c3","provider":"railway","name":"api · production",
                 "project":"prj_3","scope":"","stream":"svc_1/env_1/production"}]"#,
        );
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].stream, "svc_1/env_1/production");
    }

    fn key(project: &str) -> Key {
        Key {
            id: "k".into(),
            provider: "railway".into(),
            label: "k".into(),
            account: String::new(),
            project: project.into(),
        }
    }

    /// Une clé commune vaut partout ; une clé réservée, chez elle seulement.
    #[test]
    fn une_cle_reservee_ne_sert_que_son_projet() {
        assert!(serves(&key(""), "p1"));
        assert!(serves(&key("p1"), "p1"));
        assert!(!serves(&key("p1"), "p2"));
    }

    /// Le fichier d'avant n'avait pas de projet : ses clés restent communes.
    #[test]
    fn une_cle_d_avant_reste_commune() {
        let k: Key = serde_json::from_str(
            r#"{"id":"a","provider":"vercel","label":"moi","account":"moi"}"#,
        )
        .expect("une clé d'avant doit se lire");
        assert!(k.project.is_empty());
    }

    /// Le fournisseur inconnu se refuse **par son nom**, et pas par un panneau
    /// muet : c'est ce qui distingue « pas encore écrit » de « cassé ».
    #[test]
    fn un_fournisseur_inconnu_se_nomme() {
        assert!(of("vercel").is_ok());
        assert!(of("railway").is_ok());
        // `err()` et pas `unwrap_err()` : le cas passant porte un `dyn
        // Provider`, que rien n'oblige à savoir se décrire.
        let refus = of("heroku").err().expect("un inconnu doit être refusé");
        assert!(refus.contains("heroku"), "{refus}");
    }
}

// -------------------------------------------------------------------- vercel
//
// **REST.** Une URL par question, un `GET`, le jeton en `Authorization` — et
// un seul `POST`, pour relancer.

mod vercel {
    use super::{clip, http, Choice, Deployment, Opened, Provider, Stream, Target, LOG_MAX};
    use serde_json::{json, Value};

    pub struct Vercel;

    impl Provider for Vercel {
        fn id(&self) -> &'static str {
            "vercel"
        }

        /// Le compte que cette clé ouvre. Sert d'étiquette — et de preuve que la
        /// clé marche, au moment où on la colle.
        fn open(&self, token: &str) -> Result<Opened, String> {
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
            Ok(Opened {
                account: label,
                token: token.to_string(),
            })
        }

        /// Tous les projets que la clé voit : les personnels, puis ceux de
        /// chaque équipe. Un périmètre qui échoue n'éteint pas les autres — une
        /// clé d'équipe n'a souvent pas de compte personnel à montrer.
        fn choices(&self, token: &str) -> Result<Vec<Choice>, String> {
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

            // **Un projet, une ligne.** Le périmètre par défaut d'une clé
            // d'équipe liste les projets de l'équipe *sans* étiquette, puis
            // l'appel explicite les reliste avec : le même identifiant arrivait
            // deux fois, et cocher l'un cochait l'autre. On garde une seule
            // entrée — celle qui sait nommer son équipe.
            let mut order: Vec<String> = Vec::new();
            let mut by_id: std::collections::HashMap<String, Choice> =
                std::collections::HashMap::new();
            let mut last_err = String::new();
            for (scope, scope_name) in &scopes {
                let url = if scope.is_empty() {
                    "https://api.vercel.com/v9/projects?limit=100".to_string()
                } else {
                    format!("https://api.vercel.com/v9/projects?limit=100&teamId={scope}")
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
                                provider: String::new(),
                                project: id.to_string(),
                                name: name.to_string(),
                                scope: scope.clone(),
                                scope_name: scope_name.clone(),
                            };
                            match by_id.get_mut(id) {
                                Some(existing) => {
                                    if existing.scope.is_empty() && !choice.scope.is_empty() {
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

        /// **Les branches, et c'est tout ce que Vercel sait découper.**
        ///
        /// Il n'y a pas de « liste des branches » chez lui : une branche
        /// n'existe que par ses déploiements. On lit donc les derniers et on
        /// relève les noms — ce qui est exactement la bonne définition ici, une
        /// branche jamais déployée n'ayant pas de « dernier » à suivre.
        fn streams(&self, token: &str, choice: &Choice) -> Result<Vec<Stream>, String> {
            let url = format!(
                "https://api.vercel.com/v6/deployments?projectId={}&limit=30{}",
                choice.project,
                scope_suffix(&choice.scope)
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
                    out.push(Stream {
                        id: branch.clone(),
                        name: branch,
                    });
                }
            }
            Ok(out)
        }

        /// **Le dernier, et rien d'autre.** Le panneau répond à « où en est
        /// cette branche ? », pas à « que s'est-il passé ? » — l'historique,
        /// c'est le tableau de bord du fournisseur qui l'a déjà.
        ///
        /// Une requête `limit=1` filtrée par les métadonnées git — la seule
        /// façon d'avoir *vraiment* le dernier d'une branche calme, que trente
        /// déploiements d'une autre auraient poussée hors de toute page. Le
        /// préfixe de forge est essayé dans l'ordre ; on s'arrête au premier qui
        /// répond.
        fn latest(&self, token: &str, target: &Target) -> Result<Option<Deployment>, String> {
            if target.stream.is_empty() {
                return Ok(query(token, target, "&limit=1")?.into_iter().next());
            }
            for forge in ["github", "gitlab", "bitbucket"] {
                let found = query(
                    token,
                    target,
                    &format!("&limit=1&meta-{forge}CommitRef={}", q(&target.stream)),
                )?;
                if let Some(d) = found.into_iter().next() {
                    return Ok(Some(d));
                }
            }
            Ok(None)
        }

        fn log(&self, token: &str, target: &Target, deployment_id: &str) -> Result<String, String> {
            let url = format!(
                "https://api.vercel.com/v3/deployments/{}/events?builds=1&limit=500{}",
                deployment_id,
                scope_suffix(&target.scope)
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
            Ok(clip(out, LOG_MAX, "[…début du journal coupé]"))
        }

        /// `POST /v13/deployments` avec `deploymentId` : c'est ce que fait le
        /// bouton « Redeploy » du tableau de bord.
        ///
        /// **`target` est obligatoire en pratique.** Absent, Vercel fait une
        /// préversion — relancer une production sans le dire ne remettrait
        /// rien en ligne. On le relit sur le déploiement lui-même, avec son
        /// nom, que l'API exige et que la liste ne nous a pas gardé.
        ///
        /// `forceNew=1` : sans lui, Vercel peut reconnaître un build identique
        /// et ne rien refaire — précisément ce qu'on ne veut pas, puisque ce
        /// qui a changé (les variables) ne se voit pas dans le code.
        fn redeploy(&self, token: &str, target: &Target, deployment: &Deployment) -> Result<(), String> {
            let suffix = scope_suffix(&target.scope);
            let original = get(
                token,
                &format!(
                    "https://api.vercel.com/v13/deployments/{}?{}",
                    deployment.id,
                    suffix.trim_start_matches('&')
                ),
            )?;
            let name = original
                .get("name")
                .and_then(Value::as_str)
                .ok_or("Vercel ne dit pas le nom de ce déploiement")?;
            let mut body = json!({
                "name": name,
                "project": target.project,
                "deploymentId": deployment.id,
            });
            if let Some(env) = original.get("target").and_then(Value::as_str) {
                body["target"] = json!(env);
            }
            send(
                token,
                &format!("https://api.vercel.com/v13/deployments?forceNew=1{suffix}"),
                &body,
            )?;
            Ok(())
        }
    }

    fn get(token: &str, url: &str) -> Result<Value, String> {
        let resp = http()
            .get(url)
            .header("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(|e| format!("appel impossible : {e}"))?;
        read(resp)
    }

    /// Le corps sérialisé à la main, pour la même raison que chez Railway :
    /// `send_json` demande une option de `ureq` qu'on n'active pas.
    fn send(token: &str, url: &str, body: &Value) -> Result<Value, String> {
        let bytes = serde_json::to_vec(body).map_err(|e| format!("requête illisible : {e}"))?;
        let resp = http()
            .post(url)
            .header("Authorization", &format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .send(&bytes[..])
            .map_err(|e| format!("appel impossible : {e}"))?;
        read(resp)
    }

    fn read(mut resp: ureq::http::Response<ureq::Body>) -> Result<Value, String> {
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

    /// `&teamId=` quand la cible en porte une : sans elle, l'API cherche dans le
    /// compte personnel et répond « projet inconnu » pour un projet d'équipe
    /// parfaitement réel.
    fn scope_suffix(scope: &str) -> String {
        if scope.is_empty() {
            String::new()
        } else {
            format!("&teamId={scope}")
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

    /// La première clé servie : Vercel préfixe ses métadonnées git du nom de la
    /// forge (`githubCommitRef`, `gitlabCommitRef`…), et le projet peut vivre
    /// sur n'importe laquelle.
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

    fn query(token: &str, target: &Target, extra: &str) -> Result<Vec<Deployment>, String> {
        let url = format!(
            "https://api.vercel.com/v6/deployments?projectId={}{}{}",
            target.project,
            scope_suffix(&target.scope),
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
}

// ------------------------------------------------------------------- railway
//
// **GraphQL.** Un seul point d'entrée, tout en `POST`, et les erreurs arrivent
// dans un `200` — c'est la première chose à lire, avant même le code HTTP.
//
// **Trois identifiants, pas deux.** Chez Vercel un projet se déploie ; chez
// Railway un projet *contient* des services, et chaque service se déploie dans
// chaque environnement. Lire un déploiement demande donc `projectId`,
// `serviceId` et `environmentId`. Les deux derniers tiennent dans
// `Target::stream`, avec le nom de l'environnement en troisième — ce nom dit à
// lui seul si l'on regarde une production ou une préversion, et l'y ranger
// évite une requête de plus à chaque battement du guetteur.
//
// **La branche ne se demande pas.** Elle n'est pas un axe de requête chez
// Railway : c'est le service qui est câblé à une branche, et la branche d'un
// déploiement ne se lit qu'après coup, dans `meta`. C'est ce constat qui a fait
// abandonner « une cible, des branches » pour « une cible, un flux ».

mod railway {
    use super::{clip, http, Choice, Deployment, Opened, Provider, Stream, Target, LOG_MAX};
    use serde_json::{json, Value};

    pub struct Railway;

    const API: &str = "https://backboard.railway.com/graphql/v2";

    impl Provider for Railway {
        fn id(&self) -> &'static str {
            "railway"
        }

        /// **Un jeton de workspace n'a pas d'identité personnelle à donner**, et
        /// `me` lui répond `null`. On retombe alors sur ce qu'on cherchait
        /// vraiment : la preuve que la clé ouvre quelque chose. Lister les
        /// projets la donne, et l'étiquette reste honnête — c'est un accès
        /// Railway, sans plus de précision, et le nom saisi par l'humain est là
        /// pour dire lequel.
        ///
        /// **Un jeton de projet ne passe pas du tout par là.** Il se présente
        /// dans un autre en-tête, ne connaît ni `me` ni `projects`, et ne voit
        /// qu'un projet dans un environnement. Rien dans sa forme ne le
        /// distingue d'un jeton de compte : on l'essaie comme tel quand l'autre
        /// essai a échoué, et s'il répond on le range marqué (voir [`PROJECT`]).
        fn open(&self, token: &str) -> Result<Opened, String> {
            let account = (|| {
                if let Ok(data) = call(token, "query { me { name email } }", json!({})) {
                    let me = data.get("me").unwrap_or(&Value::Null);
                    let label = ["name", "email"]
                        .iter()
                        .find_map(|k| me.get(k).and_then(Value::as_str))
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if !label.is_empty() {
                        return Ok(label);
                    }
                }
                call(token, PROJECTS, json!({}))?;
                Ok::<_, String>("Railway".into())
            })();
            let first = match account {
                Ok(account) => {
                    return Ok(Opened {
                        account,
                        token: token.to_string(),
                    })
                }
                Err(e) => e,
            };

            // Déjà marqué : celui qui le colle sait ce qu'il fait, on ne le
            // marque pas deux fois.
            let marked = if token.starts_with(PROJECT) {
                token.to_string()
            } else {
                format!("{PROJECT}{token}")
            };
            // Le premier refus est celui qu'on rend si celui-ci échoue aussi :
            // la plupart des clés collées sont des clés de compte, et c'est
            // leur refus qui dit ce qui ne va pas.
            let (project, _) = scoped(&marked).map_err(|_| first)?;
            let name = call(&marked, PROJECT_NAME, json!({ "id": project }))
                .ok()
                .and_then(|d| d.pointer("/project/name").and_then(Value::as_str).map(str::to_string))
                .unwrap_or(project);
            Ok(Opened {
                account: format!("{name} (jeton de projet)"),
                token: marked,
            })
        }

        fn choices(&self, token: &str) -> Result<Vec<Choice>, String> {
            // Un jeton de projet ne liste rien : il n'y a qu'un projet à
            // proposer, celui qu'il ouvre.
            if token.starts_with(PROJECT) {
                let (project, _) = scoped(token)?;
                let name = call(token, PROJECT_NAME, json!({ "id": project }))
                    .ok()
                    .and_then(|d| {
                        d.pointer("/project/name").and_then(Value::as_str).map(str::to_string)
                    })
                    .unwrap_or_else(|| project.clone());
                return Ok(vec![Choice {
                    provider: String::new(),
                    project,
                    name,
                    scope: String::new(),
                    scope_name: String::new(),
                }]);
            }
            let data = call(token, PROJECTS, json!({}))?;
            let out: Vec<Choice> = nodes(&data, "/projects/edges")
                .iter()
                .filter_map(|p| {
                    let id = p.get("id").and_then(Value::as_str)?;
                    Some(Choice {
                        provider: String::new(),
                        project: id.to_string(),
                        name: p
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(id)
                            .to_string(),
                        // Railway ne demande pas de portée pour lire : le projet
                        // suffit. Rien à ranger, donc, plutôt qu'un champ rempli
                        // pour la forme.
                        scope: String::new(),
                        scope_name: String::new(),
                    })
                })
                .collect();
            if out.is_empty() {
                return Err("cette clé ne voit aucun projet".into());
            }
            Ok(out)
        }

        /// Le produit des services par les environnements : c'est exactement ce
        /// qui se déploie, un déploiement Railway étant toujours « ce service,
        /// dans cet environnement ».
        ///
        /// L'environnement ne se nomme qu'à plusieurs — un projet qui n'a que
        /// `production` afficherait la même parenthèse sur chaque ligne, et elle
        /// ne distinguerait rien.
        fn streams(&self, token: &str, choice: &Choice) -> Result<Vec<Stream>, String> {
            let data = call(token, STREAMS, json!({ "id": choice.project }))?;
            let services = nodes(&data, "/project/services/edges");
            let mut envs = nodes(&data, "/project/environments/edges");
            // Un jeton de projet n'ouvre qu'un environnement : proposer les
            // autres, ce serait proposer des cibles qui répondront « refusé ».
            if token.starts_with(PROJECT) {
                let (_, env) = scoped(token)?;
                envs.retain(|e| e.get("id").and_then(Value::as_str) == Some(env.as_str()));
            }
            if services.is_empty() || envs.is_empty() {
                return Ok(Vec::new());
            }

            let mut out = Vec::new();
            for s in &services {
                let (Some(sid), sname) = (
                    s.get("id").and_then(Value::as_str),
                    s.get("name").and_then(Value::as_str).unwrap_or(""),
                ) else {
                    continue;
                };
                for e in &envs {
                    let Some(eid) = e.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let ename = e.get("name").and_then(Value::as_str).unwrap_or("");
                    out.push(Stream {
                        id: format!("{sid}/{eid}/{ename}"),
                        name: if envs.len() > 1 {
                            format!("{sname} · {ename}")
                        } else {
                            sname.to_string()
                        },
                    });
                }
            }
            Ok(out)
        }

        fn latest(&self, token: &str, target: &Target) -> Result<Option<Deployment>, String> {
            let (service, env, env_name) = parse(&target.stream);
            let mut input = json!({ "projectId": target.project });
            if !service.is_empty() {
                input["serviceId"] = json!(service);
            }
            if !env.is_empty() {
                input["environmentId"] = json!(env);
            }

            let data = call(token, LATEST, json!({ "input": input }))?;
            let Some(d) = nodes(&data, "/deployments/edges").into_iter().next() else {
                return Ok(None);
            };

            let meta = d.get("meta").cloned().unwrap_or(Value::Null);
            // `staticUrl` est le domaine stable du service ; `url` change à
            // chaque déploiement. C'est le premier qu'on veut ouvrir, et le
            // second ne sert que s'il manque.
            let host = ["staticUrl", "url"]
                .iter()
                .find_map(|k| d.get(k).and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();

            Ok(Some(Deployment {
                id: d
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                target: target.id.clone(),
                state: state_of(d.get("status").and_then(Value::as_str).unwrap_or("")),
                // L'environnement dit tout : c'est lui qui sépare une
                // production d'une préversion chez Railway, pas un drapeau
                // porté par le déploiement.
                env: if env_name.eq_ignore_ascii_case("production") {
                    "production".into()
                } else {
                    "preview".into()
                },
                branch: meta_str(&meta, &["branch", "commitRef", "gitBranch"]),
                commit: meta_str(&meta, &["commitHash", "commitSha", "commit"]),
                message: meta_str(&meta, &["commitMessage", "message"]),
                url: match host.is_empty() {
                    true => String::new(),
                    false if host.starts_with("http") => host,
                    false => format!("https://{host}"),
                },
                created: millis(d.get("createdAt").and_then(Value::as_str).unwrap_or("")),
            }))
        }

        /// Le journal de build d'abord, celui du service ensuite.
        ///
        /// Les deux échecs ne s'écrivent pas au même endroit : un build cassé
        /// laisse ses traces dans `buildLogs`, un service qui démarre puis meurt
        /// dans `deploymentLogs`. Chercher dans un seul, c'est rendre « journal
        /// vide » la moitié du temps, au moment précis où l'agent en a besoin.
        fn log(&self, token: &str, target: &Target, deployment: &str) -> Result<String, String> {
            let _ = target;
            let mut last = String::new();
            for (query, field) in [(BUILD_LOGS, "buildLogs"), (DEPLOY_LOGS, "deploymentLogs")] {
                match call(token, query, json!({ "id": deployment, "limit": 500 })) {
                    Ok(data) => {
                        let out = lines(&data, field);
                        if !out.trim().is_empty() {
                            return Ok(clip(out, LOG_MAX, "[…début du journal coupé]"));
                        }
                    }
                    Err(e) => last = e,
                }
            }
            Err(if last.is_empty() {
                "journal vide — le build n'a peut-être rien écrit".into()
            } else {
                last
            })
        }

        /// **`serviceInstanceDeployV2`, pas `deploymentRedeploy`.** Le second
        /// rejoue un déploiement existant, et rien dans la documentation ne dit
        /// s'il en garde les variables ; le premier en crée un neuf à partir de
        /// la configuration actuelle du service — variables comprises, ce qui
        /// est toute la question. Le service repart de sa source : le dernier
        /// commit de sa branche, qui est celui qu'il avait déjà quand rien n'a
        /// été poussé depuis.
        ///
        /// Sans flux — une cible d'avant, qui suivait le projet entier — il n'y
        /// a pas de service à nommer : on retombe sur la relance du déploiement.
        fn redeploy(&self, token: &str, target: &Target, deployment: &Deployment) -> Result<(), String> {
            let (service, env, _) = parse(&target.stream);
            if service.is_empty() || env.is_empty() {
                call(token, REDEPLOY, json!({ "id": deployment.id }))?;
            } else {
                call(token, DEPLOY, json!({ "serviceId": service, "environmentId": env }))?;
            }
            Ok(())
        }
    }

    const DEPLOY: &str = "mutation deploy($serviceId: String!, $environmentId: String!) {
        serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId)
    }";

    const REDEPLOY: &str = "mutation redeploy($id: String!) {
        deploymentRedeploy(id: $id) { id }
    }";

    const PROJECTS: &str = "query { projects { edges { node { id name } } } }";

    /// La marque d'un jeton de projet, posée par [`Railway::open`] devant le
    /// jeton rangé au coffre, et relue par [`call`] seul. Elle ne sort jamais
    /// d'ici — l'humain colle le jeton nu, Railway le reçoit nu.
    const PROJECT: &str = "project:";

    const PROJECT_TOKEN: &str = "query { projectToken { projectId environmentId } }";

    const PROJECT_NAME: &str = "query name($id: String!) { project(id: $id) { name } }";

    /// Le projet et l'environnement qu'un jeton de projet ouvre.
    fn scoped(token: &str) -> Result<(String, String), String> {
        let data = call(token, PROJECT_TOKEN, json!({}))?;
        let field = |k: &str| {
            data.pointer(&format!("/projectToken/{k}"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let project = field("projectId");
        if project.is_empty() {
            return Err("Railway ne dit pas quel projet ce jeton ouvre".into());
        }
        Ok((project, field("environmentId")))
    }

    const STREAMS: &str = "query streams($id: String!) {
        project(id: $id) {
            services { edges { node { id name } } }
            environments { edges { node { id name } } }
        }
    }";

    const LATEST: &str = "query last($input: DeploymentListInput!) {
        deployments(input: $input, first: 1) {
            edges { node { id status createdAt url staticUrl meta } }
        }
    }";

    const BUILD_LOGS: &str = "query build($id: String!, $limit: Int) {
        buildLogs(deploymentId: $id, limit: $limit) { message }
    }";

    const DEPLOY_LOGS: &str = "query deploy($id: String!, $limit: Int) {
        deploymentLogs(deploymentId: $id, limit: $limit) { message }
    }";

    /// **Les erreurs d'abord, le code HTTP ensuite.** GraphQL répond `200` avec
    /// un tableau `errors` : lire le statut en premier ferait passer un jeton
    /// révoqué pour un succès, et l'on chercherait ensuite pourquoi `data` est
    /// vide.
    fn call(token: &str, query: &str, variables: Value) -> Result<Value, String> {
        // Le corps sérialisé à la main plutôt que par `send_json` : celui-ci
        // demande une option de `ureq` qu'on n'active pas, et le seul service
        // qu'il rendrait — poser l'en-tête — tient sur une ligne. Même forme
        // que `voice.rs`, qui envoie déjà ses octets avec son type.
        let body = serde_json::to_vec(&json!({ "query": query, "variables": variables }))
            .map_err(|e| format!("requête illisible : {e}"))?;

        // Deux sortes de jetons, deux en-têtes : c'est tout ce que la marque
        // change, et c'est le seul endroit qui la lit.
        let (header, value) = match token.strip_prefix(PROJECT) {
            Some(raw) => ("Project-Access-Token", raw.to_string()),
            None => ("Authorization", format!("Bearer {token}")),
        };
        let mut resp = http()
            .post(API)
            .header(header, &value)
            .header("Content-Type", "application/json")
            .send(&body[..])
            .map_err(|e| format!("appel impossible : {e}"))?;

        let status = resp.status();
        let text = resp
            .body_mut()
            .read_to_string()
            .map_err(|e| format!("réponse illisible : {e}"))?;
        let parsed: Value =
            serde_json::from_str(&text).map_err(|e| format!("réponse illisible : {e}"))?;

        if let Some(said) = parsed.pointer("/errors/0/message").and_then(Value::as_str) {
            return Err(format!("Railway a répondu : {said}"));
        }
        if !status.is_success() {
            return Err(format!("Railway a répondu {status}"));
        }
        parsed
            .get("data")
            .filter(|d| !d.is_null())
            .cloned()
            .ok_or_else(|| "réponse sans données".to_string())
    }

    /// Les `node` d'une connexion Relay, dépouillés de leurs `edges`.
    fn nodes(data: &Value, path: &str) -> Vec<Value> {
        data.pointer(path)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|e| e.get("node").cloned()).collect())
            .unwrap_or_default()
    }

    /// `service/environnement/nom`, tel que `streams` l'a écrit.
    ///
    /// `splitn(3)` et pas `split` : le nom d'un environnement peut contenir une
    /// barre, les deux identifiants qui le précèdent non.
    fn parse(stream: &str) -> (&str, &str, &str) {
        let mut parts = stream.splitn(3, '/');
        (
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
        )
    }

    /// Le vocabulaire de Railway, ramené au nôtre.
    ///
    /// **`REMOVED` est le piège.** C'est ce que devient un déploiement quand le
    /// suivant prend sa place : un état définitif, et fréquent. Le ranger parmi
    /// les états vivants ferait tourner le guetteur trente minutes pour rien ;
    /// le ranger dans `ready` annoncerait un succès pour quelque chose qui n'est
    /// plus en ligne. `canceled` est le seul des trois qui ne mente pas — un
    /// verdict, sans prétendre à la réussite.
    ///
    /// `ACTIVE` et `COMPLETED` disent la même chose de deux natures de travail :
    /// un service web reste actif, une tâche s'achève. Les deux ont réussi.
    fn state_of(raw: &str) -> String {
        match raw {
            "INITIALIZING" | "QUEUED" | "WAITING" | "NEEDS_APPROVAL" => "queued",
            "BUILDING" | "DEPLOYING" => "building",
            "SUCCESS" | "ACTIVE" | "COMPLETED" | "SLEEPING" => "ready",
            "FAILED" | "CRASHED" => "error",
            "REMOVED" | "REMOVING" | "SKIPPED" => "canceled",
            other => return other.to_lowercase(),
        }
        .to_string()
    }

    /// **`meta` est un JSON libre, et Railway ne documente pas son contenu.**
    ///
    /// On essaie donc plusieurs noms plutôt qu'un seul, et l'on rend vide si
    /// aucun ne répond : le panneau perd une branche affichée, il ne casse pas.
    /// C'est une supposition assumée — à corriger sur du constaté, le jour où
    /// un vrai déploiement passe par ici.
    fn meta_str(meta: &Value, keys: &[&str]) -> String {
        keys.iter()
            .find_map(|k| meta.get(*k).and_then(Value::as_str))
            .unwrap_or("")
            .to_string()
    }

    /// Railway date en ISO 8601 ; la maison compte en millisecondes.
    fn millis(raw: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(raw)
            .map(|d| d.timestamp_millis())
            .unwrap_or(0)
    }

    fn lines(data: &Value, field: &str) -> String {
        let mut out = String::new();
        for row in data.get(field).and_then(Value::as_array).unwrap_or(&Vec::new()) {
            if let Some(m) = row.get("message").and_then(Value::as_str) {
                out.push_str(m);
                out.push('\n');
            }
        }
        out
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Le flux se relit tel qu'il s'écrit, y compris quand l'environnement
        /// porte une barre dans son nom.
        #[test]
        fn le_flux_se_relit_entier() {
            assert_eq!(parse("svc_1/env_2/production"), ("svc_1", "env_2", "production"));
            assert_eq!(parse("svc_1/env_2/pr/42"), ("svc_1", "env_2", "pr/42"));
            assert_eq!(parse(""), ("", "", ""));
        }

        /// **Le piège de `REMOVED`.** Ni vivant — le guetteur tournerait pour
        /// rien — ni réussi.
        #[test]
        fn un_deploiement_retire_est_un_verdict_sans_etre_un_succes() {
            assert_eq!(state_of("REMOVED"), "canceled");
            assert!(super::super::settled(&state_of("REMOVED")));
            assert_ne!(state_of("REMOVED"), "ready");
        }

        /// Un service qui tourne et une tâche qui s'achève ont tous deux réussi.
        #[test]
        fn actif_et_termine_ont_reussi_tous_les_deux() {
            for s in ["SUCCESS", "ACTIVE", "COMPLETED"] {
                assert_eq!(state_of(s), "ready", "{s}");
            }
        }

        /// Un état qu'on ne connaît pas ne doit surtout pas passer pour
        /// définitif : le guetteur continuerait de regarder, ce qui est le bon
        /// défaut.
        #[test]
        fn un_etat_inconnu_reste_en_cours() {
            assert!(!super::super::settled(&state_of("SOMETHING_NEW")));
        }

        #[test]
        fn la_date_iso_devient_des_millisecondes() {
            assert_eq!(millis("1970-01-01T00:00:01Z"), 1000);
            assert_eq!(millis("pas une date"), 0);
        }
    }
}
