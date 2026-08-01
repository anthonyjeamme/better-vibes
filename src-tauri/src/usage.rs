//! Ce que l'outil a dépensé.
//!
//! **On mesure la machine, jamais la personne.** La charte §4 interdit de
//! compter l'activité — messages envoyés, tâches lancées, agents occupés —
//! parce qu'un outil qui félicite d'avoir beaucoup lancé entraîne à beaucoup
//! lancer. Ce module ne compte rien de tout ça : il compte des tokens et des
//! dollars, qui sont des propriétés de l'outil et non des performances de
//! quelqu'un. Et il existe parce que la thèse « faire mieux avec moins cher »
//! est une affirmation vérifiable, que le §9 demande de **mesurer plutôt que de
//! supposer**.
//!
//! La source principale est le stockage de Claude Code, comme pour `sessions` :
//! on le lit, on n'y écrit jamais. Chaque ligne d'agent porte son `usage` et son
//! modèle — il n'y a donc rien à instrumenter, tout est déjà sur le disque, y
//! compris pour les sessions tenues au terminal avant que cet outil existe.
//!
//! ## Les quatre provenances
//!
//! Un token n'a pas le même sens selon qui l'a demandé, et la distinction ne se
//! lit pas au même endroit pour chacune :
//!
//! | provenance | ce que c'est | comment on la reconnaît |
//! |---|---|---|
//! | `terminal` | Claude Code en ligne de commande, hors de cet outil | `entrypoint` de la **ligne** |
//! | `conversation` | une colonne — un échange avec un humain en face | `entrypoint` + registre des sessions |
//! | `exécution` | le fil `MAIN` — résolution de tâche, séance, question posée sur un log ; personne n'y répond | idem, `kind: work` |
//! | `outil` | les agents jetables : découpe, titrage, analyse de services, regroupement de commits, résolution de captures | **notre propre registre** (voir plus bas) |
//!
//! **La provenance se lit ligne par ligne, jamais fichier par fichier.** Un fil
//! adopté depuis le sélecteur de reprise contient les deux : trois mille
//! réponses tapées au terminal, puis les nôtres à la suite. Attribuer tout le
//! fichier à son propriétaire actuel faisait porter à `conversation` un millier
//! de dollars de travail qui ne venait pas d'elle.
//!
//! ## Pourquoi les agents jetables ont besoin d'un registre à eux
//!
//! `acp::oneshot` **efface son fichier de session** en partant, pour qu'une
//! analyse ponctuelle ne vienne pas polluer la liste de ce qu'on propose de
//! reprendre. C'est juste, et ça rendait leur coût définitivement invisible :
//! on supprimait la preuve. Or ce sont précisément les dépenses qu'on ne voit
//! jamais passer, puisqu'elles n'ont pas d'interlocuteur.
//!
//! On récolte donc **avant** d'effacer, dans `.better-vibes/usage.jsonl` — un
//! fichier du dépôt, comme tout le reste de l'état de travail (§6). En ajout
//! seul, une ligne par agent jetable, avec ce à quoi il a servi.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use crate::projects::SharedStore;

/// Tarifs par million de tokens, en dollars.
///
/// Une table en dur est une dette : les prix changent sans nous prévenir. On la
/// paie sciemment plutôt que d'afficher des tokens bruts — « moins cher » est
/// la thèse du projet, et une thèse ne se vérifie pas dans une unité qu'on ne
/// paie pas.
///
/// Un modèle absent d'ici est **compté et nommé**, jamais estimé au tarif du
/// voisin : un chiffre faux coûte plus cher qu'un chiffre manquant, parce qu'on
/// ne sait pas qu'il est faux.
struct Price {
    input: f64,
    output: f64,
}

fn price_of(model: &str) -> Option<Price> {
    let p = |input, output| Some(Price { input, output });
    match model {
        m if m.starts_with("claude-fable-") || m.starts_with("claude-mythos-") => p(10.0, 50.0),
        m if m.starts_with("claude-opus-") => p(5.0, 25.0),
        m if m.starts_with("claude-sonnet-") => p(3.0, 15.0),
        m if m.starts_with("claude-haiku-") => p(1.0, 5.0),
        _ => None,
    }
}

/// Ce que le cache coûte, en multiple du tarif d'entrée du modèle.
///
/// Lire est dix fois moins cher qu'entrer du neuf ; écrire coûte un quart de
/// plus, et le double si l'on veut que ça tienne une heure. C'est toute
/// l'économie du système, en trois nombres.
const CACHE_READ: f64 = 0.1;
const CACHE_WRITE_5M: f64 = 1.25;
const CACHE_WRITE_1H: f64 = 2.0;

/// Un cumul brut, avant tarification. La distinction des deux durées de cache
/// n'est pas cosmétique : elles ne coûtent pas le même prix.
#[derive(Default, Clone, Copy)]
struct Raw {
    messages: u64,
    input: u64,
    write_5m: u64,
    write_1h: u64,
    read: u64,
    output: u64,
}

impl Raw {
    fn add(&mut self, o: &Raw) {
        self.messages += o.messages;
        self.input += o.input;
        self.write_5m += o.write_5m;
        self.write_1h += o.write_1h;
        self.read += o.read;
        self.output += o.output;
    }
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub messages: u64,
    pub input: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub output: u64,
    /// En dollars.
    pub cost: f64,
    /// Ce que ces mêmes tokens auraient coûté sans cache — tout en entrée
    /// fraîche. C'est le seul chiffre qui dise ce que le cache rapporte, et
    /// c'est pour lui que cet écran existe.
    pub cost_uncached: f64,
    /// Vrai si au moins un modèle de ce lot n'a pas de tarif connu : les
    /// tokens sont justes, le coût est incomplet, et il faut le dire.
    pub partial: bool,
}

/// Une tranche nommée du total — un modèle, une provenance, un usage.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slice {
    pub name: String,
    #[serde(flatten)]
    pub bucket: Bucket,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub total: Bucket,
    pub by_model: Vec<Slice>,
    /// Qui a demandé ces tokens : `terminal`, `conversation`, `exécution`,
    /// `outil`. Une seule ventilation plutôt que deux qui se recoupent — la
    /// provenance et l'usage sont la même question posée deux fois.
    pub by_source: Vec<Slice>,
    /// À quoi ont servi les agents jetables, fonction par fonction. C'est la
    /// seule dépense qu'on ne voit jamais passer : elle n'a pas
    /// d'interlocuteur et rien ne l'annonce.
    pub by_tool: Vec<Slice>,
    /// Une entrée par fil, `name` portant son identifiant de session. Ce qu'il
    /// a coûté ne se déduit d'aucune autre ventilation : c'est la seule qui
    /// répond à « laquelle de mes conversations a coûté ça ».
    ///
    /// Les agents jetables n'y sont pas — leurs fichiers n'existent plus, et
    /// c'est le registre du §4 qui les porte.
    pub by_session: Vec<Slice>,
    pub sessions: u64,
    /// Messages produits par des sous-agents.
    pub sidechains: u64,
    /// Les modèles dont on ignore le tarif. Nommés, jamais devinés.
    pub unpriced: Vec<String>,
}

/// Le cumul d'un fichier, et jusqu'où on l'a lu.
///
/// **Les fichiers de session ne font que grandir par la fin.** C'est ce qui
/// rend le cache honnête : on reprend à l'octet où l'on s'était arrêté, et
/// rouvrir l'écran ne relit pas les vingt-huit mégaoctets déjà comptés. Si le
/// fichier a rétréci, c'est qu'il a été remplacé — on repart de zéro plutôt
/// que d'additionner deux vies différentes.
#[derive(Default, Clone)]
struct Scan {
    offset: u64,
    rows: HashMap<Key, Raw>,
    sidechains: u64,
}

#[derive(Hash, PartialEq, Eq, Clone)]
struct Key {
    model: String,
    origin: String,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Scan>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Scan>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Étend le cumul d'un fichier avec ce qui s'y est ajouté depuis la dernière
/// lecture.
fn extend(path: &Path, scan: &mut Scan) {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return;
    };
    if file.seek(SeekFrom::Start(scan.offset)).is_err() {
        return;
    }
    let mut raw = Vec::new();
    if file.read_to_end(&mut raw).is_err() {
        return;
    }

    // On ne consomme que des lignes entières : le fichier est peut-être en
    // train d'être écrit et la dernière serait tronquée. Ce qu'on laisse
    // derrière sera relu au prochain passage — c'est le prix d'un compte juste.
    let Some(last) = raw.iter().rposition(|b| *b == b'\n') else {
        return;
    };
    let end = last + 1;

    for line in String::from_utf8_lossy(&raw[..end]).lines() {
        // Seules les lignes de l'agent portent une consommation. Le test de
        // sous-chaîne évite de désérialiser des mégaoctets de messages et de
        // résultats d'outils pour rien : un faux positif se paie d'une analyse
        // inutile, jamais d'un chiffre faux — le type est revérifié après.
        if !line.contains("\"assistant\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if v.get("type").and_then(serde_json::Value::as_str) != Some("assistant") {
            continue;
        }
        if v.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true) {
            scan.sidechains += 1;
        }

        let model = v
            .pointer("/message/model")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("modèle inconnu")
            .to_string();

        // Même règle que la liste des sessions : `sdk` est ce que nous
        // lançons, tout le reste vient du terminal. **Par ligne** : un fil
        // adopté porte les deux, et le fichier ne tranche pas.
        let origin = match v.get("entrypoint").and_then(serde_json::Value::as_str) {
            Some(e) if e.starts_with("sdk") => "sdk",
            _ => "cli",
        }
        .to_string();

        let Some(u) = v.pointer("/message/usage") else {
            continue;
        };
        let n = |k: &str| u.get(k).and_then(serde_json::Value::as_u64).unwrap_or(0);

        // Le détail des deux durées quand il est là, le total au tarif court
        // sinon : sous-estimer une dépense est moins grave que l'inventer.
        let (write_5m, write_1h) = match u.get("cache_creation") {
            Some(c) => (
                c.get("ephemeral_5m_input_tokens")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0),
                c.get("ephemeral_1h_input_tokens")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0),
            ),
            None => (n("cache_creation_input_tokens"), 0),
        };

        scan.rows.entry(Key { model, origin }).or_default().add(&Raw {
            messages: 1,
            input: n("input_tokens"),
            write_5m,
            write_1h,
            read: n("cache_read_input_tokens"),
            output: n("output_tokens"),
        });
    }

    scan.offset += end as u64;
}

/// Tarife un cumul. Le calcul se fait **par modèle** : les additionner avant de
/// les tarifer donnerait un prix moyen qui n'est celui de personne.
fn bucket(by_model: &HashMap<String, Raw>) -> Bucket {
    let mut b = Bucket::default();
    for (model, r) in by_model {
        b.messages += r.messages;
        b.input += r.input;
        b.cache_write += r.write_5m + r.write_1h;
        b.cache_read += r.read;
        b.output += r.output;

        let Some(p) = price_of(model) else {
            b.partial = true;
            continue;
        };
        const M: f64 = 1_000_000.0;
        b.cost += (r.input as f64 * p.input
            + r.write_5m as f64 * p.input * CACHE_WRITE_5M
            + r.write_1h as f64 * p.input * CACHE_WRITE_1H
            + r.read as f64 * p.input * CACHE_READ
            + r.output as f64 * p.output)
            / M;
        b.cost_uncached += ((r.input + r.write_5m + r.write_1h + r.read) as f64 * p.input
            + r.output as f64 * p.output)
            / M;
    }
    b
}

const DIR: &str = ".better-vibes";
const LEDGER: &str = "usage.jsonl";

/// Une ligne du registre des agents jetables.
#[derive(serde::Deserialize, Serialize)]
struct Entry {
    at: String,
    /// À quoi il a servi — « découpe », « titre »… Le mot est écrit par
    /// l'appelant, qui est le seul à le savoir.
    label: String,
    model: String,
    messages: u64,
    input: u64,
    write_5m: u64,
    write_1h: u64,
    read: u64,
    output: u64,
}

/// Relève la consommation d'une session jetable **avant** qu'elle soit
/// effacée, et l'ajoute au registre du projet.
///
/// Appelé par `acp::oneshot`, qui est le seul à savoir qu'un fichier est sur le
/// point de disparaître. Tout échec est silencieux : perdre une ligne de
/// comptabilité est un désagrément, empêcher une découpe de tâche serait une
/// panne.
pub fn harvest(cwd: &Path, label: &str, session: &Path) {
    let mut scan = Scan::default();
    extend(session, &mut scan);
    if scan.rows.is_empty() {
        return;
    }

    // Le compte est par modèle : une session jetable n'en change pas en cours
    // de route, mais rien ne nous oblige à le supposer.
    let mut by_model: HashMap<String, Raw> = HashMap::new();
    for (key, r) in &scan.rows {
        by_model.entry(key.model.clone()).or_default().add(r);
    }

    let dir = cwd.join(DIR);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LEDGER))
    else {
        return;
    };

    use std::io::Write;
    let at = crate::tasks::now_stamp();
    for (model, r) in by_model {
        let line = Entry {
            at: at.clone(),
            label: label.to_string(),
            model,
            messages: r.messages,
            input: r.input,
            write_5m: r.write_5m,
            write_1h: r.write_1h,
            read: r.read,
            output: r.output,
        };
        if let Ok(json) = serde_json::to_string(&line) {
            let _ = writeln!(file, "{json}");
        }
    }
}

/// Le registre, relu. Rendu par étiquette : c'est ce qui répond à « laquelle de
/// nos fonctions internes coûte le plus ».
fn ledger(cwd: &Path) -> HashMap<String, HashMap<String, Raw>> {
    let mut out: HashMap<String, HashMap<String, Raw>> = HashMap::new();
    let Ok(raw) = std::fs::read_to_string(cwd.join(DIR).join(LEDGER)) else {
        return out;
    };
    for line in raw.lines() {
        let Ok(e) = serde_json::from_str::<Entry>(line) else {
            continue;
        };
        out.entry(e.label)
            .or_default()
            .entry(e.model)
            .or_default()
            .add(&Raw {
                messages: e.messages,
                input: e.input,
                write_5m: e.write_5m,
                write_1h: e.write_1h,
                read: e.read,
                output: e.output,
            });
    }
    out
}

type Sliced = HashMap<String, HashMap<String, Raw>>;

fn push(into: &mut Sliced, name: &str, model: &str, r: &Raw) {
    into.entry(name.to_string())
        .or_default()
        .entry(model.to_string())
        .or_default()
        .add(r);
}

/// Les tranches, la plus chère d'abord. Une liste triée par coût se lit ; une
/// liste triée par nom se déchiffre.
fn slices(from: Sliced) -> Vec<Slice> {
    let mut out: Vec<Slice> = from
        .into_iter()
        .map(|(name, models)| Slice {
            name,
            bucket: bucket(&models),
        })
        .collect();
    out.sort_by(|a, b| {
        b.bucket
            .cost
            .partial_cmp(&a.bucket.cost)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.bucket.messages.cmp(&a.bucket.messages))
    });
    out
}

fn collect(root: &Path, kinds: &HashMap<String, String>) -> Usage {
    let mut out = Usage::default();
    let Some(projects) = crate::sessions::home().map(|h| h.join(".claude").join("projects")) else {
        return out;
    };
    let Ok(dirs) = std::fs::read_dir(&projects) else {
        return out;
    };

    // Les sous-dossiers comptent, exactement comme pour la liste des sessions :
    // un fil lancé depuis `app/` appartient au projet tout autant.
    let prefix = crate::sessions::encode(root);
    let files: Vec<PathBuf> = dirs
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .is_some_and(|n| n == prefix || n.starts_with(&format!("{prefix}-")))
        })
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.filter_map(Result::ok).map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect();

    let mut total: HashMap<String, Raw> = HashMap::new();
    let (mut models, mut sources, mut fils) =
        (Sliced::new(), Sliced::new(), Sliced::new());
    let mut unpriced: Vec<String> = Vec::new();

    // Le verrou est tenu pendant tout le parcours, ce que le §10 interdit
    // d'ordinaire. Il est tenable ici parce que **rien d'autre ne le prend** :
    // ce n'est pas une ressource partagée mais le cache privé de cette
    // lecture, et deux ouvertures simultanées de l'écran doivent justement se
    // sérialiser plutôt que de scanner deux fois les mêmes octets. Le fil
    // principal, lui, n'attend rien — on est dans `spawn_blocking`.
    let mut cache = cache().lock().unwrap();
    for path in files {
        let len = path.metadata().map(|m| m.len()).unwrap_or(0);
        let scan = cache.entry(path.clone()).or_default();
        // Un fichier plus court qu'à la dernière lecture n'est plus le même.
        if len < scan.offset {
            *scan = Scan::default();
        }
        if len > scan.offset {
            extend(&path, scan);
        }

        out.sessions += 1;
        out.sidechains += scan.sidechains;

        // À quoi servait **notre** part de ce fil. Le registre ne connaît que
        // les sessions que nous avons ouvertes ; par défaut c'est un échange,
        // parce que l'ancienne forme d'entrée ne disait pas encore son usage.
        let id = path.file_stem().map(|s| s.to_string_lossy().to_string());
        let ours = match id.as_deref().and_then(|i| kinds.get(i)).map(String::as_str) {
            Some("work") => "exécution",
            _ => "conversation",
        };

        for (key, r) in &scan.rows {
            if price_of(&key.model).is_none() && !unpriced.contains(&key.model) {
                unpriced.push(key.model.clone());
            }
            // Le fichier ne tranche pas : la ligne, si. Un fil adopté attribue
            // ses lignes de terminal au terminal, et les nôtres à nous.
            let source = if key.origin == "sdk" { ours } else { "terminal" };
            total.entry(key.model.clone()).or_default().add(r);
            push(&mut models, &key.model, &key.model, r);
            push(&mut sources, source, &key.model, r);
            if let Some(id) = id.as_deref() {
                push(&mut fils, id, &key.model, r);
            }
        }
    }
    drop(cache);

    // Les agents jetables, dont les fichiers de session n'existent plus.
    let tools = ledger(root);
    for models_of in tools.values() {
        for (model, r) in models_of {
            if price_of(model).is_none() && !unpriced.contains(model) {
                unpriced.push(model.clone());
            }
            total.entry(model.clone()).or_default().add(r);
            push(&mut models, model, model, r);
            push(&mut sources, "outil", model, r);
        }
    }

    out.total = bucket(&total);
    out.by_model = slices(models);
    out.by_source = slices(sources);
    out.by_tool = slices(tools);
    out.by_session = slices(fils);
    unpriced.sort();
    out.unpriced = unpriced;
    out
}

/// **`async` obligatoire.** Une commande synchrone tourne sur le fil principal,
/// qui est la boucle d'événements de la fenêtre : parcourir des dizaines de
/// mégaoctets y gèlerait toute l'interface. C'est le piège du §10, et il a déjà
/// été payé quatre fois.
#[tauri::command]
pub async fn usage_read(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Usage, String> {
    let Some(root) = store.lock().unwrap().get(&project_id).map(|p| p.path) else {
        return Ok(Usage::default());
    };
    let kinds = crate::acp::session_kinds(&app);
    tauri::async_runtime::spawn_blocking(move || collect(&root, &kinds))
        .await
        .map_err(|e| format!("lecture de la consommation interrompue : {e}"))
}
