//! Tasks.
//!
//! **One file per task**, `.better-vibes/tasks/<id>.md`, in the repo (§6). One
//! file per task isn't cosmetic: the day several agents work in parallel, a
//! single file would be a guaranteed point of contention. This way, each writes
//! its own.
//!
//! A format deliberately readable and editable by hand:
//!
//! ```md
//! ---
//! id: 20260730-184233
//! title: Fix the health bar flicker
//! state: a_valider
//! created: 2026-07-30T18:42:33
//! updated: 2026-07-30T18:51:02
//! ---
//!
//! ## Request
//! …
//!
//! ## Result
//! …
//!
//! ## To check
//! - [ ] open the editor, drop below 20% health
//! - [x] check the bar no longer flickers
//! ```

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;
use crate::held::held;

const DIR: &str = ".better-vibes";
const SUB: &str = "tasks";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    EnAttente,
    /// L'agent a lu, il n'a rien écrit, et il rend ce qu'il a compris.
    ///
    /// L'état qui manquait, et il porte la thèse : on valide l'intention, pas
    /// le diff. Cinq lignes lues avant coûtent cent fois moins que quatre cents
    /// lignes de diff après — c'est l'invariant 1, et il n'existait nulle part.
    Cadrage,
    EnCours,
    AValider,
    Terminee,
    Echouee,
    /// The agent stopped of its own accord: too big, or more complicated than
    /// expected. That is **not** a failure — it's a question put to the human,
    /// and it's waiting for a conversation, not a retry.
    Bloquee,
    /// Retirée avant d'avoir touché à quoi que ce soit : en attente, ou arrêtée
    /// sur son cadrage. Rien à vérifier derrière.
    Annulee,
    /// **Coupée en plein travail**, par l'humain. Distincte d'`echouee` : ce
    /// n'est pas l'agent qui a buté, c'est quelqu'un qui l'a arrêté — et ce
    /// qu'il avait écrit est peut-être encore là, à moitié.
    Interrompue,
}

/// The timestamp of work, in the only format we write.
///
/// The same as on the interface side (`src/lib/stamp.ts`): sorts as plain text,
/// in local time — the one the human reads. There were two generators and two
/// formats in the same header; now there is one on each side of the border.
pub fn now_stamp() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

/// A task's identifier: the date reduced to its digits. It's enough to tell
/// them apart, and it orders the folder chronologically with nothing more.
pub fn new_id() -> String {
    now_stamp().chars().filter(char::is_ascii_digit).collect()
}

impl TaskState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskState::EnAttente => "en_attente",
            TaskState::Cadrage => "cadrage",
            TaskState::EnCours => "en_cours",
            TaskState::AValider => "a_valider",
            TaskState::Terminee => "terminee",
            TaskState::Echouee => "echouee",
            TaskState::Bloquee => "bloquee",
            TaskState::Annulee => "annulee",
            TaskState::Interrompue => "interrompue",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "cadrage" => TaskState::Cadrage,
            "en_cours" => TaskState::EnCours,
            "a_valider" => TaskState::AValider,
            "terminee" => TaskState::Terminee,
            "echouee" => TaskState::Echouee,
            "bloquee" => TaskState::Bloquee,
            "annulee" => TaskState::Annulee,
            "interrompue" => TaskState::Interrompue,
            _ => TaskState::EnAttente,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub text: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    pub state: TaskState,
    pub created: String,
    pub updated: String,
    /// What was asked, as it was asked.
    pub request: String,
    /// The summary returned by the agent.
    pub result: String,
    /// What the agent **saw without doing**: a problem next door, a lead, a
    /// debt noticed in passing.
    ///
    /// The third movement of a report, and the one that was missing. “What was
    /// done” and “what to check” each had their place; everything noticed along
    /// the way had none, so it was lost. Yet it's often what has the most
    /// value, because nobody will find it any other way.
    ///
    /// Empty is normal: most tasks report nothing.
    #[serde(default)]
    pub notes: String,
    /// What is left for you to check yourself.
    pub checks: Vec<Check>,
    /// The commit that closed the task. Empty while it isn't closed.
    /// That's what makes the closure consultable: a hash leads to a diff.
    #[serde(default)]
    pub commit: String,
    /// The parent task's id. Empty for a top-level task.
    ///
    /// No tree in memory and no index file: parenthood is one line in the
    /// header, and the hierarchy is rebuilt on read. One file per task stays
    /// true, and two agents don't tread on each other.
    #[serde(default)]
    pub parent: String,

    /// **La tâche dont celle-ci est née.** Un lien latéral, sans hiérarchie.
    ///
    /// `parent` découpe : un but prévoit ses morceaux, et le tout se lit comme
    /// un sommaire. Ce lien-ci ne prévoit rien — on travaillait sur une chose,
    /// elle en a fait apparaître une autre, et les deux restent des tâches de
    /// plein droit. Rapporté du terrain : faute de champ, l'agent citait
    /// l'identifiant dans la prose de la demande, où rien ne le rend cliquable
    /// et où personne ne le cherche.
    ///
    /// **Une seule, et c'est un choix.** Naître a une origine ; un ensemble
    /// deviendrait un « voir aussi », c'est-à-dire l'endroit où les liens vont
    /// mourir. Toutes les autres attaches du fichier sont singulières — `parent`,
    /// `capture`, `commit` — et celle-ci ne fait pas exception.
    ///
    /// L'identifiant est vérifié à l'écriture : une origine qui n'existe pas
    /// afficherait un lien que personne ne peut suivre.
    #[serde(default)]
    pub born: String,

    /// **Le sujet dont cette tâche relève.** Vide si elle n'est née dans aucun.
    ///
    /// Un sujet portait un cap et rien d'autre — un nom, quelques lignes de
    /// cadrage, tous deux écrits à la main. Il disait donc ce qu'on veut, jamais
    /// ce qu'on a fait, et reprendre un fil revenait à reconstruire son état de
    /// zéro. Rapporté du terrain, par l'agent lui-même : « le préambule me donne
    /// le cap, mais pas l'état du sujet — ni les tâches déjà ouvertes dessus.
    /// Si un fil est censé être reprenable, c'est probablement le premier truc à
    /// injecter. » Il ne manquait pas une ligne au préambule : il manquait ce
    /// lien, sans lequel la ligne n'a rien à dire.
    ///
    /// **Posé par l'atelier, jamais par l'agent.** Le fil sait dans quel sujet
    /// il parle ; le demander en paramètre offrirait surtout l'occasion de se
    /// tromper, et un rattachement faux est pire qu'absent — il ferait remonter
    /// sous un cap du travail qui n'en relève pas.
    ///
    /// Vérifié à l'écriture, comme `born` : un sujet supprimé laisserait sinon
    /// des tâches rattachées à un cap que plus personne ne peut lire.
    #[serde(default)]
    pub subject: String,

    /// Timestamp of the capture this subtask resolves. Empty otherwise.
    ///
    /// That link is what lets us show progress **on the page**, at the spot the
    /// remark was about.
    #[serde(default)]
    pub capture: String,
    /// Relative path to the shot of the spot, copied from the capture.
    ///
    /// The task carried the capture's timestamp and nothing else: to find the
    /// image you had to reformat it and hope to land on the right file name — a
    /// link no reader could resolve. The path is here because it is **known at
    /// the moment we write it**.
    #[serde(default)]
    pub shot: String,
    /// Ce qu'on vise, et **à quoi on saura que c'est fini**.
    ///
    /// Ce qui distingue un **but** d'une tâche : une tâche porte sa méthode de
    /// preuve (charte §3), un but porte sa définition de fin. Sans elle,
    /// « terminé » est une humeur — on ferme quand on en a assez.
    ///
    /// Vide pour l'écrasante majorité des tâches, et c'est normal : une retouche
    /// n'a pas de but, elle a une demande.
    #[serde(default)]
    pub goal: String,

    /// Les arbitrages pris en discutant, avec leur raison.
    ///
    /// « Les pistes sont des lignes et pas des calques, parce que… ». La charte
    /// (§3) appelle ça une **Décision**, ici à l'échelon le plus local : ce qui
    /// n'est vrai que dans cette tâche. Ce qui déborde remonte au domaine ou au
    /// projet — on ne recopie pas, on promeut.
    ///
    /// **N'importe quelle tâche peut en porter**, et ce n'est plus réservé aux
    /// buts. La restriction protégeait contre la dilution : si tout le monde
    /// décide, plus rien ne dit où sont les arbitrages qui comptent. Sauf
    /// qu'elle ne diluait rien, elle perdait — rapporté du terrain, « vendorer
    /// le tokenizer plutôt que publier un paquet partagé, parce qu'il n'importe
    /// rien et qu'il n'y a pas de workspace pnpm » est une décision entière,
    /// prise sur une retouche, et le schéma l'a envoyée finir en prose dans la
    /// demande. La rareté ne se tient pas par le schéma, qui refuse tout ou
    /// accepte tout : elle se tient par la consigne, où elle est discutable.
    ///
    /// Attention au dépotoir : §3 impose un budget qui **refuse plutôt que de
    /// dégrader**. Une tâche qui décide à chaque fois n'a plus de décisions,
    /// elle a un journal.
    #[serde(default)]
    pub decisions: String,

    /// **Ce qui reste et n'a pas encore de tâche.**
    ///
    /// Le champ qui empêche la progression de mentir. `TaskList` dérive `3/7`
    /// des enfants fermés — la charte l'exige, jamais auto-déclaré. Mais une
    /// progression dérivée ne dit la vérité **que si la liste est complète** :
    /// s'il reste cinq choses sans tâche, `3/7` n'est pas une mesure, c'est une
    /// illusion de fin, et elle trompe au pire moment — quand on croit arriver.
    ///
    /// Une liste de choses, **jamais un plan** : ni date, ni ordre, ni
    /// estimation. C'est là que §8 — « pas de gestion de projet » — se teste.
    #[serde(default)]
    pub frontier: Vec<String>,

    // ------------------------------------------------------ le cadrage
    //
    // Quatre champs, rendus par l'agent **avant** d'écrire une ligne de code, et
    // validés d'un geste. Vides tant que la tâche n'a pas été cadrée.
    //
    // Ils ne sont pas un compte rendu : un compte rendu dit ce qui a été fait,
    // ceux-là disent ce qui va l'être. C'est toute la différence entre relire un
    // diff et arbitrer une intention.

    /// Ce que l'agent a compris de la demande, reformulé.
    ///
    /// Le seul champ qui attrape un malentendu avant qu'il coûte : une demande
    /// mal lue produit un diff juste sur le mauvais problème, et rien dans le
    /// diff ne le dit.
    #[serde(default)]
    pub grasp: String,

    /// Les fichiers qu'il compte toucher.
    ///
    /// **Une prédiction, pas une promesse.** Un agent qui découvre en route
    /// qu'il touche autre chose n'est pas arrêté — `ordonnanceur.md` :
    /// « on élargit en silence si c'est libre, et le commit dira la vérité à la
    /// fin ». C'est l'empreinte dont l'ordonnanceur aura besoin, obtenue au seul
    /// moment où quelqu'un est en mesure de la donner.
    #[serde(default)]
    pub touch: Vec<String>,

    /// Comment il prouvera que c'est juste : une commande, ou quoi regarder.
    ///
    /// La charte l'exige d'une tâche — « elle doit porter sa méthode de preuve ».
    /// Décidée avant, elle est discutable ; décidée après, elle justifie ce qui
    /// a été fait.
    #[serde(default)]
    pub proof: String,

    /// Ce dont il n'est pas sûr. Vide est le cas normal.
    ///
    /// Non vide, c'est une question, et une question fait passer la tâche en
    /// `bloquee` plutôt qu'en exécution : la charte veut qu'une tâche ambiguë
    /// **remonte en question** au lieu d'atterrir en diff hors sujet.
    #[serde(default)]
    pub unsure: String,

    /// The areas of the product this task touches (`domains.json`).
    ///
    /// **Several, and that's the point.** One touch-up often adds in two places
    /// at once; a single domain would force splitting the task to satisfy the
    /// bookkeeping, when a task is the unit of **intent**, not of footprint. See
    /// `docs/ordonnanceur.md`.
    ///
    /// Empty is the normal state: a project with no declared domains works, and
    /// a task born before they existed stays readable.
    #[serde(default)]
    pub domain: Vec<String>,
    /// What the task **is**: `bug`, `feature`, `chore`. Empty = unclassified.
    ///
    /// A second axis, and above all **not a domain**: the charter (§3)
    /// explicitly rules out “bugs / features / debt” as a split, because it maps
    /// to no area of files and therefore can't serve as a footprint. It must
    /// never feed the scheduler. The domain says *where*, the nature says
    /// *what*.
    ///
    /// The vocabulary is **closed and in the code**, not configurable: three
    /// values are read at a glance, ten become the self-maintaining taxonomy we
    /// forbid ourselves. And absence stands for “other” — a “misc” box always
    /// fills up with everything.
    #[serde(default)]
    pub nature: String,
    /// **L'onglet d'enchaînement qui l'a envoyée.** Vide pour toutes les autres.
    ///
    /// L'onglet ne montre que les siennes, et c'est ce champ qui le permet —
    /// la tâche reste une tâche ordinaire, visible dans l'atelier comme les
    /// autres. Rien ne vérifie que l'onglet existe encore : fermé, il laisse
    /// des tâches qui ne sont plus montrées que là.
    #[serde(default)]
    pub chain: String,
    /// Lire et proposer un cadrage avant d'écrire, plutôt que partir droit.
    /// Choisi à l'envoi, tâche par tâche.
    #[serde(default)]
    pub confirm: bool,
    /// Le moment où elle est passée `en_cours`, la dernière fois. Ce qui donne
    /// sa durée : `updated` bouge encore après, au commit.
    #[serde(default)]
    pub started: String,
}

/// The only accepted natures. Everything else is dropped on write.
pub const NATURES: [&str; 3] = ["bug", "feature", "chore"];

// -------------------------------------------------------------------- file

fn dir(store: &SharedStore, project_id: &str) -> Result<PathBuf, String> {
    Ok(crate::projects::root_of(store, project_id)?.join(DIR).join(SUB))
}

fn render(task: &Task) -> String {
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("id: {}\n", task.id));
    out.push_str(&format!("title: {}\n", task.title.replace('\n', " ")));
    out.push_str(&format!("state: {}\n", task.state.as_str()));
    out.push_str(&format!("created: {}\n", task.created));
    out.push_str(&format!("updated: {}\n", task.updated));
    if !task.commit.is_empty() {
        out.push_str(&format!("commit: {}\n", task.commit));
    }
    if !task.parent.is_empty() {
        out.push_str(&format!("parent: {}\n", task.parent));
    }
    if !task.born.is_empty() {
        out.push_str(&format!("born: {}\n", task.born));
    }
    if !task.subject.is_empty() {
        out.push_str(&format!("subject: {}\n", task.subject));
    }
    if !task.capture.is_empty() {
        out.push_str(&format!("capture: {}\n", task.capture));
    }
    // `parse` le relit depuis toujours ; sans cette ligne, le chemin de l'image
    // survivait à la création et pas au premier changement d'état — chaque
    // réécriture du fichier le perdait sans un mot.
    if !task.shot.is_empty() {
        out.push_str(&format!("shot: {}\n", task.shot));
    }
    if !task.domain.is_empty() {
        out.push_str(&format!("domain: {}\n", task.domain.join(", ")));
    }
    if !task.nature.is_empty() {
        out.push_str(&format!("nature: {}\n", task.nature));
    }
    if !task.chain.is_empty() {
        out.push_str(&format!("chain: {}\n", task.chain));
    }
    if task.confirm {
        out.push_str("confirm: true\n");
    }
    if !task.started.is_empty() {
        out.push_str(&format!("started: {}\n", task.started));
    }
    out.push_str("---\n\n");

    out.push_str("## Demande\n\n");
    out.push_str(task.request.trim());
    out.push_str("\n\n");

    // Les trois blocs d'un but, avant le rendu : ils décrivent ce qu'on cherche,
    // le rendu décrit ce qu'on a obtenu. L'ordre du fichier est celui de la
    // lecture.
    if !task.goal.trim().is_empty() {
        out.push_str("## Le but\n\n");
        out.push_str(task.goal.trim());
        out.push_str("\n\n");
    }

    if !task.decisions.trim().is_empty() {
        out.push_str("## Ce qu'on a décidé\n\n");
        out.push_str(task.decisions.trim());
        out.push_str("\n\n");
    }

    if !task.grasp.trim().is_empty() {
        out.push_str("## Ce que j'ai compris\n\n");
        out.push_str(task.grasp.trim());
        out.push_str("\n\n");
    }

    if !task.touch.is_empty() {
        out.push_str("## Ce que je vais toucher\n\n");
        for f in &task.touch {
            out.push_str(&format!("- {}\n", f.trim()));
        }
        out.push('\n');
    }

    if !task.proof.trim().is_empty() {
        out.push_str("## Comment je le prouve\n\n");
        out.push_str(task.proof.trim());
        out.push_str("\n\n");
    }

    if !task.unsure.trim().is_empty() {
        out.push_str("## Ce dont je ne suis pas sûr\n\n");
        out.push_str(task.unsure.trim());
        out.push_str("\n\n");
    }

    if !task.frontier.is_empty() {
        out.push_str("## Ce qui reste, sans tâche\n\n");
        for item in &task.frontier {
            out.push_str(&format!("- {}\n", item.trim()));
        }
        out.push('\n');
    }

    if !task.result.trim().is_empty() {
        out.push_str("## Rendu\n\n");
        out.push_str(task.result.trim());
        out.push_str("\n\n");
    }

    if !task.notes.trim().is_empty() {
        out.push_str("## À signaler\n\n");
        out.push_str(task.notes.trim());
        out.push_str("\n\n");
    }

    if !task.checks.is_empty() {
        out.push_str("## À vérifier\n\n");
        for c in &task.checks {
            out.push_str(&format!(
                "- [{}] {}\n",
                if c.done { "x" } else { " " },
                c.text.trim()
            ));
        }
        out.push('\n');
    }

    out
}

/// Une liste à puces, relue comme une liste.
///
/// Sans les cases : ni la frontière ni l'empreinte ne se cochent — un élément
/// en sort en devenant autre chose, pas en se rayant.
fn bullets(section: &str) -> Vec<String> {
    section
        .lines()
        .filter_map(|l| l.trim().strip_prefix("- ").map(str::trim))
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}

fn parse(raw: &str) -> Option<Task> {
    let rest = raw.strip_prefix("---")?;
    let end = rest.find("\n---")?;
    let (head, body) = rest.split_at(end);
    let body = body.trim_start_matches("\n---").trim_start();

    let mut id = String::new();
    let mut title = String::new();
    let mut state = TaskState::EnAttente;
    let mut created = String::new();
    let mut updated = String::new();
    let mut commit = String::new();
    let mut parent = String::new();
    let mut born = String::new();
    let mut subject = String::new();
    let mut capture = String::new();
    let mut shot = String::new();
    let mut domain: Vec<String> = Vec::new();
    let mut nature = String::new();
    let mut chain = String::new();
    let mut confirm = false;
    let mut started = String::new();

    for line in head.lines() {
        let Some((k, v)) = line.split_once(": ") else {
            continue;
        };
        let v = v.trim().to_string();
        match k.trim() {
            "id" => id = v,
            "title" => title = v,
            "state" => state = TaskState::parse(&v),
            "created" => created = v,
            "updated" => updated = v,
            "commit" => commit = v,
            "parent" => parent = v,
            "born" => born = v,
            "subject" => subject = v,
            "capture" => capture = v,
            "shot" => shot = v,
            "nature" => nature = v,
            "chain" => chain = v,
            "confirm" => confirm = v == "true",
            "started" => started = v,
            "domain" => {
                domain = v
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            }
            _ => {}
        }
    }
    if id.is_empty() {
        return None;
    }

    let section = |name: &str| -> String {
        let marker = format!("## {name}");
        let Some(start) = body.find(&marker) else {
            return String::new();
        };
        let after = &body[start + marker.len()..];
        let end = after.find("\n## ").unwrap_or(after.len());
        after[..end].trim().to_string()
    };

    let checks = section("À vérifier")
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            let done = l.starts_with("- [x]") || l.starts_with("- [X]");
            let open = l.starts_with("- [ ]");
            if !done && !open {
                return None;
            }
            Some(Check {
                text: l[5..].trim().to_string(),
                done,
            })
        })
        .collect();

    // Une liste à puces, relue comme une liste. Même forme que « À vérifier »,
    // sans les cases : rien à cocher, une frontière se vide en devenant des
    // tâches, pas en se rayant.
    let frontier = bullets(&section("Ce qui reste, sans tâche"));

    Some(Task {
        id,
        title,
        shot,
        state,
        created,
        updated,
        request: section("Demande"),
        grasp: section("Ce que j'ai compris"),
        touch: bullets(&section("Ce que je vais toucher")),
        proof: section("Comment je le prouve"),
        unsure: section("Ce dont je ne suis pas sûr"),
        goal: section("Le but"),
        decisions: section("Ce qu'on a décidé"),
        frontier,
        result: section("Rendu"),
        notes: section("À signaler"),
        checks,
        commit,
        parent,
        born,
        subject,
        capture,
        domain,
        nature,
        chain,
        confirm,
        started,
    })
}

/// The tasks have moved.
///
/// They live in files, and **several windows watch them**: the workshop, the
/// preview, tomorrow something else. Without this signal, a task created from
/// the browser appeared nowhere else until the next reload — the board lied
/// without knowing it.
fn notify(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit("tasks://changed", ());
}

fn save(store: &SharedStore, project_id: &str, task: &Task) -> Result<(), String> {
    let dir = dir(store, project_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;
    crate::fsx::write_atomic(dir.join(format!("{}.md", task.id)), render(task))
        .map_err(|e| format!("cannot write: {e}"))
}

/// Tenir le fichier d'une tâche le temps de la lire et de la réécrire.
///
/// L'interface et le serveur MCP écrivent les mêmes fichiers depuis des fils
/// différents ; une tâche lue par l'un pendant que l'autre la réécrit perdait
/// l'une des deux modifications. Voir `jsonfile::hold`.
fn hold(
    store: &SharedStore,
    project_id: &str,
    id: &str,
) -> Result<std::sync::MutexGuard<'static, ()>, String> {
    Ok(crate::jsonfile::hold(&dir(store, project_id)?.join(format!("{id}.md"))))
}

fn load(store: &SharedStore, project_id: &str, id: &str) -> Result<Task, String> {
    let path = dir(store, project_id)?.join(format!("{id}.md"));
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("cannot read: {e}"))?;
    parse(&raw).ok_or_else(|| format!("unreadable task: {id}"))
}

// ----------------------------------------------------------- decomposition

/// The breakdown instruction.
///
/// It's the most critical point of the system: everything that follows inherits
/// the quality of this breakdown. Hence three explicit rules — one intent per
/// task, retractions respected, and above all **not the internal steps of
/// execution**, which would turn the board into an agent's plan.
const DECOMPOSE_PROMPT: &str = r#"Voici des notes prises en vrac par un développeur pendant qu'il utilisait son produit. Découpe-les en tâches.

Règles impératives :
- **une intention par tâche** : si deux points parlent du même changement, fusionne ; si un point en contient deux, sépare ;
- **respecte les rétractations** : si le texte revient plus loin sur un point (« finalement non », « oublie le 3 », « en fait ça va »), n'en fais PAS une tâche ;
- **n'invente rien** : n'ajoute aucune tâche qui ne soit pas dans le texte, même si elle te semble évidente ou souhaitable ;
- **pas d'étapes d'exécution** : « lire le fichier », « lancer les tests », « modifier le composant » sont ton plan de travail, pas des tâches. Une tâche doit pouvoir être close indépendamment et vouloir dire quelque chose pour l'utilisateur ;
- si un point est trop vague pour être exécuté, garde-le quand même en tâche et dis dans `request` ce qui manque pour pouvoir agir.

`title` : une ligne courte et concrète, à l'infinitif.
`request` : ce qu'il faut savoir pour faire le travail, repris du texte. Vide si le titre suffit.

Réponds UNIQUEMENT avec un bloc ```json, sans aucun texte avant ni après :

```json
{"tasks":[{"title":"Corriger le clignotement de la barre de vie","request":"Se produit sous 20 % de vie, dans le HUD."}]}
```

Les notes :

"#;

#[derive(Debug, Serialize, Deserialize)]
pub struct Proposed {
    pub title: String,
    #[serde(default)]
    pub request: String,
}

#[derive(Deserialize)]
struct ProposedList {
    #[serde(default)]
    tasks: Vec<Proposed>,
}

/// Breaks scratch text into **proposed** tasks. Writes nothing: the human is
/// the one who promotes (§1).
#[tauri::command]
pub async fn tasks_decompose(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    text: String,
) -> Result<Vec<Proposed>, String> {
    let cwd = {
        let guard = held(&store);
        guard
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
            .to_string_lossy()
            .to_string()
    };

    let prompt = format!("{DECOMPOSE_PROMPT}{text}");

    // Not the cheapest model: breaking work down is a judgement, not an
    // extraction. It's where quality matters most.
    let handle = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "breakdown",
            &prompt,
            Some("sonnet"),
            std::time::Duration::from_secs(240),
        )
    })
    .await
    .map_err(|e| format!("breakdown interrupted: {e}"))??;

    let start = answer.find('{').ok_or_else(|| {
        format!("unusable answer from the agent:\n{answer}")
    })?;
    let end = answer.rfind('}').unwrap_or(answer.len());
    serde_json::from_str::<ProposedList>(&answer[start..=end])
        .map(|l| l.tasks)
        .map_err(|e| format!("unreadable breakdown ({e}):\n{answer}"))
}

// ---------------------------------------------------------------- commands

/// **`async`**: a living project accumulates hundreds of task files, all
/// re-read on every change. That has no business on the main thread.
#[tauri::command]
pub async fn tasks_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Task>, String> {
    let dir = dir(&store, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || list_in(&dir))
        .await
        .map_err(|e| format!("reading the tasks was interrupted: {e}"))
}

/// Internal read, for callers already running off the main thread.
pub fn list_of(store: &SharedStore, project_id: &str) -> Vec<Task> {
    dir(store, project_id).map(|d| list_in(&d)).unwrap_or_default()
}

fn list_in(dir: &std::path::Path) -> Vec<Task> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut out: Vec<Task> = entries
        .filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "md"))
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|raw| parse(&raw))
        .collect();

    // Most recently touched first: that's what you look at.
    out.sort_by(|a, b| b.updated.cmp(&a.updated));
    out
}

#[tauri::command(async)]
pub fn task_create(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    title: String,
    stamp: String,
    id: String,
    request: Option<String>,
    parent: Option<String>,
    capture: Option<String>,
    shot: Option<String>,
    chain: Option<String>,
    confirm: Option<bool>,
) -> Result<Task, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("empty task".into());
    }
    let request = request
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| title.to_string());

    let task = Task {
        id,
        // A short title for the card, the full request below.
        title: title.lines().next().unwrap_or(title).chars().take(120).collect(),
        state: TaskState::EnAttente,
        created: stamp.clone(),
        updated: stamp,
        request,
        grasp: String::new(),
        touch: Vec::new(),
        proof: String::new(),
        unsure: String::new(),
        goal: String::new(),
        decisions: String::new(),
        frontier: Vec::new(),
        result: String::new(),
        notes: String::new(),
        checks: Vec::new(),
        commit: String::new(),
        parent: parent.unwrap_or_default(),
        // Née d'une autre : c'est un lien que l'agent pose en cours de route.
        // Rien ne l'ouvre depuis l'interface, où l'on crée à partir de notes ou
        // de captures — il n'y a pas d'origine à désigner.
        born: String::new(),
        // Créée depuis l'atelier ou une capture, hors de tout fil : il n'y a pas
        // de cap sous lequel la ranger. Le rattachement vient du fil, et il n'y
        // en a pas ici.
        subject: String::new(),
        capture: capture.clone().unwrap_or_default(),
        shot: shot.unwrap_or_default(),
        // Created from the interface, with no agent in the loop: it's waiting to
        // be qualified. See `docs/ordonnanceur.md`.
        domain: Vec::new(),
        nature: String::new(),
        chain: chain.unwrap_or_default(),
        confirm: confirm.unwrap_or(false),
        started: String::new(),
    };
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

// ------------------------------------------------------ batch from captures

/// One title per remark, plus one for the batch — **in a single call**.
///
/// Remarks are dictated: they are raw transcriptions, with hesitations and cut
/// sentences. Truncating them at 120 characters gave titles like “About the
/// background thing, there's a problem. Actually it's teals”, cut mid-word, and
/// four tasks named “Session on”. An unreadable task list is no longer a task
/// list.
const NAME_PROMPT: &str = r#"Voici des remarques prises à la voix par un développeur en regardant une page de son produit.

Rends EXACTEMENT une ligne par élément, dans cet ordre :
- la première ligne : un titre pour le lot entier, à l'infinitif, six mots maximum, qui nomme l'ensemble et pas la première remarque
- puis une ligne par remarque, dans le même ordre : un titre court à l'infinitif, huit mots maximum

Ce sont des transcriptions vocales : tu résumes l'intention, tu ne recopies pas le verbatim. Aucun numéro, aucun tiret, aucun guillemet, aucune ponctuation finale, rien d'autre que les titres, un par ligne.

Exemples de bons titres de lot : "Retouches sur la page Tarifs", "Ajustements du formulaire d'inscription".

Les remarques :
"#;

/// Turns a batch of captures into **one** task and its subtasks.
///
/// The human's gesture is a click; the task is a by-product, not a form. That's
/// what lets us keep everything a task brings — footprint, progress, closure by
/// a commit — without charging an ounce of organisational work for it.
/// once de travail d'organisation.
#[tauri::command]
pub async fn captures_resolve(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    items: Vec<(String, String)>,
    page: String,
    stamp: String,
) -> Result<Vec<Task>, String> {
    if items.is_empty() {
        return Err("no capture to resolve".into());
    }

    let cwd = {
        let guard = held(&store);
        guard
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
            .to_string_lossy()
            .to_string()
    };

    // A title is a light judgement: we ask for it, but we don't block the
    // gesture on it. Failing that, the page's path makes an honest name.
    let listing = items
        .iter()
        .map(|(_, text)| format!("- {text}"))
        .collect::<Vec<_>>()
        .join("\n");
    let prompt = format!("{NAME_PROMPT}{listing}\n\nPage : {page}");

    let handle = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "captures",
            &prompt,
            Some("haiku"),
            std::time::Duration::from_secs(45),
        )
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default();

    // Titling is a light judgement: we ask for it, we don't block the gesture
    // on it. Each missing line falls back on its default.
    let clean = |l: &str| l.trim().trim_matches('"').trim().to_string();
    let mut lines = answer
        .lines()
        .map(clean)
        .filter(|l| !l.is_empty() && l.chars().count() < 90);

    let named = lines.next().filter(|s| !s.is_empty());
    let child_titles: Vec<String> = lines.collect();

    let title = named.unwrap_or_else(|| {
        let path = page
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .map(|(_, p)| format!("/{p}"))
            .unwrap_or_else(|| "la page".into());
        format!("Retouches sur {path}")
    });

    // The spot is known **here**: the captures are still readable. After the
    // loop they will be consumed, and the link would be lost.
    let shots: std::collections::HashMap<String, String> =
        crate::captures::captures_list(store.clone(), project_id.clone())
            .unwrap_or_default()
            .into_iter()
            .filter(|c| !c.shot.is_empty())
            .map(|c| (c.stamp, c.shot))
            .collect();

    let base = stamp
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>();

    let parent = Task {
        id: format!("{base}-lot"),
        title,
        state: TaskState::EnAttente,
        created: stamp.clone(),
        updated: stamp.clone(),
        request: format!("{} remarque(s) relevées sur {page}.", items.len()),
        grasp: String::new(),
        touch: Vec::new(),
        proof: String::new(),
        unsure: String::new(),
        goal: String::new(),
        decisions: String::new(),
        frontier: Vec::new(),
        result: String::new(),
        notes: String::new(),
        checks: Vec::new(),
        commit: String::new(),
        parent: String::new(),
        born: String::new(),
        subject: String::new(),
        capture: String::new(),
        shot: String::new(),
        domain: Vec::new(),
        nature: String::new(),
        chain: String::new(),
        confirm: false,
        started: String::new(),
    };
    save(&store, &project_id, &parent)?;

    let mut out = vec![parent.clone()];
    for (i, (capture, text)) in items.into_iter().enumerate() {
        let child = Task {
            id: format!("{base}-{i}"),
            // The summary when it came, the truncated verbatim otherwise. The
            // full verbatim stays in `request`: nothing is lost.
            title: child_titles.get(i).cloned().unwrap_or_else(|| {
                text.lines().next().unwrap_or(&text).chars().take(90).collect()
            }),
            state: TaskState::EnAttente,
            created: stamp.clone(),
            updated: stamp.clone(),
            request: text,
            // Une sous-tâche ne porte pas de but : c'est son parent qui en a un,
            // et le dupliquer sur chaque enfant en ferait une litanie.
            grasp: String::new(),
            touch: Vec::new(),
            proof: String::new(),
            unsure: String::new(),
            goal: String::new(),
            decisions: String::new(),
            frontier: Vec::new(),
            result: String::new(),
            notes: String::new(),
            checks: Vec::new(),
            commit: String::new(),
            parent: parent.id.clone(),
            born: String::new(),
            // Le parent n'en a pas non plus : il naît du même geste, hors fil.
            subject: String::new(),
            shot: shots.get(&capture).cloned().unwrap_or_default(),
            capture,
            // A remark dictated on a page has no agent to hand at the moment it
            // is said: it waits. See `docs/ordonnanceur.md`.
            domain: Vec::new(),
            nature: String::new(),
            chain: String::new(),
            confirm: false,
            started: String::new(),
        };
        save(&store, &project_id, &child)?;
        out.push(child);
    }

    notify(&app);
    Ok(out)
}

/// Corrects the nature. The agent guesses, the human settles.
///
/// Outside the vocabulary we **unclassify** rather than refuse: passing an
/// unknown value is the simplest way to erase a wrong label.
#[tauri::command(async)]
pub fn task_set_nature(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    nature: String,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    let nature = nature.trim().to_lowercase();
    task.nature = if NATURES.contains(&nature.as_str()) {
        nature
    } else {
        String::new()
    };
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

/// Removes a task, and its subtasks with it.
///
/// **Delete rather than a “cancelled” state.** The state vocabulary is closed
/// and short on purpose; one more value would lengthen every list forever for
/// the sake of a rare case. And the file is in the repository: deleting isn't
/// destroying, `git log` still has it. If it's the *decision* that matters —
/// “we said no, because” — the right form already exists: close it as
/// `terminee` with a result that explains why.
///
/// Subtasks go with the parent: orphaned, they would no longer be cards (the
/// board only shows the top level) and would become files nothing displays.
#[tauri::command(async)]
pub fn task_delete(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<(), String> {
    let task = load(&store, &project_id, &id)?;
    // We don't pull a file from under an agent that is writing into it: its
    // `task_set_result` would fail silently, and the turn would be lost.
    if task.state == TaskState::EnCours {
        return Err("a running task cannot be deleted".into());
    }

    let dir = dir(&store, &project_id)?;
    let doomed: Vec<String> = list_of(&store, &project_id)
        .into_iter()
        .filter(|t| t.parent == id)
        .map(|t| t.id)
        .chain(std::iter::once(id.clone()))
        .collect();

    for d in doomed {
        let _ = std::fs::remove_file(dir.join(format!("{d}.md")));
    }
    notify(&app);
    Ok(())
}

/// Attaches the commit that closed the task. The two find each other both ways:
/// the file carries the hash, the commit message carries the id.
#[tauri::command(async)]
pub fn task_set_commit(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    commit: String,
    stamp: String,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    task.commit = commit;
    task.state = TaskState::Terminee;
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

#[tauri::command(async)]
pub fn task_set_state(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    state: TaskState,
    stamp: String,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    if state == TaskState::EnCours {
        task.started = stamp.clone();
    }
    task.state = state;
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

// ------------------------------------------------------------- for the agent
//
// The agent used to write these files **by hand**: frontmatter rebuilt from
// memory, state vocabulary guessed. A state machine nothing enforces drifts on
// the first file written, and the drift is silent — you only notice it by
// reading. These functions are the only door.

/// Creates a task. Id and timestamp are **produced here**, never supplied:
/// that's what guarantees they are uniform.
pub fn create_of(
    app: &tauri::AppHandle,
    store: &SharedStore,
    project_id: &str,
    title: &str,
    request: Option<String>,
    parent: Option<String>,
    born: Option<String>,
    subject: Option<String>,
    domain: Vec<String>,
    nature: Option<String>,
    goal: Option<String>,
    decisions: Option<String>,
    frontier: Vec<String>,
) -> Result<Task, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("task with no title".into());
    }

    // **We keep only what is declared.** The agent chooses from the project's
    // vocabulary; an invented domain would be a label nobody can relate to
    // anything, and a wrong footprint the day it's used for scheduling. The
    // filter is here rather than in the caller: this is the only door a task is
    // born through.
    let declared = crate::domains::ids(store, project_id);
    let domain: Vec<String> = domain
        .into_iter()
        .map(|d| d.trim().to_string())
        .filter(|d| declared.iter().any(|k| k == d))
        .collect();

    // Same rule for the nature, over a vocabulary fixed in the code: outside the
    // list, we don't classify. A value kept “just in case” ends up creating a
    // category nobody decided on.
    let nature = nature
        .map(|n| n.trim().to_lowercase())
        .filter(|n| NATURES.contains(&n.as_str()))
        .unwrap_or_default();
    let parent = parent.map(|p| p.trim().to_string()).unwrap_or_default();

    // **Une origine qui n'existe pas est pire que pas d'origine** : elle
    // affiche un lien que personne ne peut suivre. Même règle que les domaines
    // — on ne garde que ce qui est déclaré. Le refus n'est pas silencieux pour
    // autant : l'appelant voit le champ vide et le dit.
    let born = born
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty())
        // Née de son propre parent : la filiation le dit déjà, et l'écrire deux
        // fois donnerait deux lignes à l'écran pour un seul lien.
        .filter(|b| *b != parent)
        .filter(|b| load(store, project_id, b).is_ok())
        .unwrap_or_default();

    // Même règle que l'origine, pour la même raison : un identifiant de sujet
    // qui ne désigne rien afficherait un cap que personne ne peut ouvrir. Ici
    // la vérification protège surtout du sujet **supprimé** — l'appelant ne
    // l'invente pas, il le tient du fil, mais un fil vit plus longtemps que le
    // sujet auquel il a été rattaché.
    let subject = subject
        .map(|s| s.trim().to_string())
        .filter(|s| crate::subjects::find(store, project_id, s).is_some())
        .unwrap_or_default();

    // Une sous-tâche n'a pas de but : son parent en a un, et le recopier sur
    // chaque enfant transformerait la lecture en litanie. On l'écarte ici
    // plutôt que de compter sur l'agent pour s'en abstenir.
    //
    // **Les décisions ne sont plus de la partie**, et c'est le seul des trois
    // champs à en sortir : un but porte sa définition de fin et sa liste de ce
    // qui reste, qui ne veulent rien dire sur une retouche. Trancher, si.
    let goal_task = parent.is_empty();
    let text = |v: Option<String>| {
        if !goal_task {
            return String::new();
        }
        v.map(|s| s.trim().to_string()).unwrap_or_default()
    };
    let frontier: Vec<String> = if goal_task {
        frontier
            .into_iter()
            .map(|f| f.trim().replace('\n', " "))
            .filter(|f| !f.is_empty())
            .collect()
    } else {
        Vec::new()
    };

    let stamp = now_stamp();
    let task = Task {
        id: new_id(),
        title: title.lines().next().unwrap_or(title).chars().take(120).collect(),
        grasp: String::new(),
        touch: Vec::new(),
        proof: String::new(),
        unsure: String::new(),
        goal: text(goal),
        decisions: decisions.map(|s| s.trim().to_string()).unwrap_or_default(),
        frontier,
        state: TaskState::EnAttente,
        created: stamp.clone(),
        updated: stamp,
        request: request
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| title.to_string()),
        result: String::new(),
        notes: String::new(),
        checks: Vec::new(),
        commit: String::new(),
        parent,
        born,
        subject,
        capture: String::new(),
        shot: String::new(),
        domain,
        nature,
        chain: String::new(),
        confirm: false,
        started: String::new(),
    };
    save(store, project_id, &task)?;
    notify(app);
    Ok(task)
}

/// Changes a task's state, refusing anything that isn't a known state.
pub fn set_state_of(
    app: &tauri::AppHandle,
    store: &SharedStore,
    project_id: &str,
    id: &str,
    state: &str,
) -> Result<Task, String> {
    let state = match state {
        "en_attente" => TaskState::EnAttente,
        "en_cours" => TaskState::EnCours,
        "a_valider" => TaskState::AValider,
        "terminee" => TaskState::Terminee,
        "echouee" => TaskState::Echouee,
        "bloquee" => TaskState::Bloquee,
        "annulee" => TaskState::Annulee,
        "interrompue" => TaskState::Interrompue,
        other => {
            return Err(format!(
                "état inconnu : « {other} ». Les seuls valides sont en_attente,                  en_cours, a_valider, terminee, echouee, bloquee, annulee, interrompue."
            ))
        }
    };
    let _held = hold(store, project_id, id)?;
    let mut task = load(store, project_id, id)?;
    task.updated = now_stamp();
    if state == TaskState::EnCours {
        task.started = task.updated.clone();
    }
    task.state = state;
    save(store, project_id, &task)?;
    notify(app);
    Ok(task)
}

/// Writes the result and switches to awaiting approval. **It isn't the task
/// that declares itself finished**: it declares itself done on its side, and
/// the human is the one who closes it.
pub fn set_result_of(
    app: &tauri::AppHandle,
    store: &SharedStore,
    project_id: &str,
    id: &str,
    result: &str,
    notes: &str,
    checks: Vec<String>,
) -> Result<Task, String> {
    let _held = hold(store, project_id, id)?;
    let mut task = load(store, project_id, id)?;
    task.result = result.trim().to_string();
    task.notes = notes.trim().to_string();
    task.checks = checks
        .into_iter()
        .map(|text| Check { text, done: false })
        .collect();
    task.state = TaskState::AValider;
    task.updated = now_stamp();
    save(store, project_id, &task)?;
    notify(app);
    Ok(task)
}

/// Reads a whole task.
pub fn get_of(store: &SharedStore, project_id: &str, id: &str) -> Result<Task, String> {
    load(store, project_id, id)
}

/// Writes the agent's summary and moves the task to awaiting approval. The
/// result is **structured**: a summary, and a list of checks — never a slab of
/// prose (invariant 7).
#[tauri::command(async)]
pub fn task_set_result(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    result: String,
    checks: Vec<String>,
    stamp: String,
    // `Option` and not `String`: the preview calls this command without it, and
    // Tauri would refuse the whole call over a missing argument. A report with
    // nothing to flag is the common case, not an omission.
    notes: Option<String>,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    task.result = result;
    task.notes = notes.unwrap_or_default().trim().to_string();
    task.checks = checks
        .into_iter()
        .filter(|c| !c.trim().is_empty())
        .map(|text| Check { text, done: false })
        .collect();
    task.state = TaskState::AValider;
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

/// Le cadrage rendu par l'agent, avant qu'il n'écrive quoi que ce soit.
///
/// La tâche passe en `cadrage` — **sauf s'il doute**. Un doute non vide fait
/// passer en `bloquee` : la charte veut qu'une tâche ambiguë remonte en
/// question plutôt que d'atterrir en diff hors sujet, et valider un cadrage
/// dont l'auteur dit lui-même ne pas être sûr serait valider dans le vide.
#[tauri::command(async)]
pub fn task_set_framing(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    grasp: String,
    touch: Vec<String>,
    proof: String,
    unsure: String,
    stamp: String,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    task.grasp = grasp.trim().to_string();
    task.touch = touch
        .into_iter()
        .map(|f| f.trim().replace('\n', " "))
        .filter(|f| !f.is_empty())
        .collect();
    task.proof = proof.trim().to_string();
    task.unsure = unsure.trim().to_string();
    task.state = if task.unsure.is_empty() {
        TaskState::Cadrage
    } else {
        TaskState::Bloquee
    };
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

/// La frontière, réécrite en entier.
///
/// **En entier et pas par ajout**, parce que le geste qui compte est le
/// retrait : un élément quitte la frontière en **devenant une sous-tâche**, et
/// une liste qui ne fait que grandir cesse d'être un compte honnête au bout de
/// trois jours — elle redevient le fourre-tout que la charte reproche à une
/// mémoire non bornée. Une commande qui remplace sert les deux sens.
///
/// L'horodatage vient de l'interface, comme partout : le système sait formater
/// une date dans la langue et le fuseau de l'utilisateur, nous non.
#[tauri::command(async)]
pub fn task_set_frontier(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    frontier: Vec<String>,
    stamp: String,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    task.frontier = frontier
        .into_iter()
        // Une remarque tient sur une ligne : c'est une liste de choses, jamais
        // un plan. Un saut de ligne casserait la relecture du fichier.
        .map(|f| f.trim().replace('\n', " "))
        .filter(|f| !f.is_empty())
        .collect();
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

#[tauri::command(async)]
pub fn task_toggle_check(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    index: usize,
    done: bool,
    stamp: String,
) -> Result<Task, String> {
    let _held = hold(&store, &project_id, &id)?;
    let mut task = load(&store, &project_id, &id)?;
    if let Some(c) = task.checks.get_mut(index) {
        c.done = done;
    }
    task.updated = stamp;
    save(&store, &project_id, &task)?;
    notify(&app);
    Ok(task)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Un champ d'en-tête se perd **à la réécriture**, pas à la création.
    ///
    /// Le fichier porte déjà la cicatrice : `shot` survivait à `create` et pas
    /// au premier changement d'état, parce que `parse` le relisait et que
    /// `render` ne l'écrivait pas. Rien ne le disait — la tâche restait
    /// valide, elle avait juste oublié son image.
    ///
    /// Ce test ferme la porte pour tout l'en-tête d'un coup : on rend, on
    /// relit, et on compare. Un champ ajouté à la structure sans être ajouté
    /// aux deux fonctions tombe ici.
    #[test]
    fn un_aller_retour_ne_perd_aucun_lien() {
        let task = Task {
            id: "20260805200034".into(),
            title: "Le schéma des tâches est plus étroit que le travail".into(),
            state: TaskState::EnCours,
            created: "2026-08-05T20:00:34".into(),
            updated: "2026-08-05T20:16:10".into(),
            request: "Deux manques rapportés par le même agent.".into(),
            result: String::new(),
            notes: String::new(),
            checks: vec![Check { text: "ouvrir la tâche".into(), done: false }],
            commit: "a1b2c3d".into(),
            parent: "20260803120001".into(),
            born: "20260802205809".into(),
            subject: "sujet-fiche-visiteur".into(),
            capture: "05/08/2026 20:00".into(),
            shot: "attachments/12-shot.png".into(),
            goal: "Que le schéma cesse d'être plus étroit que le travail.".into(),
            decisions: "**On ouvre les décisions à toute tâche.** Parce qu'une retouche tranche parfois pour de bon.".into(),
            frontier: vec!["le bandeau de situation ne montre pas l'origine".into()],
            grasp: String::new(),
            touch: Vec::new(),
            proof: String::new(),
            unsure: String::new(),
            domain: vec!["atelier".into(), "agent".into()],
            nature: "feature".into(),
            chain: "cmudtmaio1".into(),
            confirm: true,
            started: "2026-08-05T20:01:00".into(),
        };

        let back = parse(&render(&task)).expect("une tâche rendue se relit");

        assert_eq!(back.born, task.born, "l'origine latérale");
        assert_eq!(back.subject, task.subject, "le sujet");
        assert_eq!(back.chain, task.chain, "l'onglet d'enchaînement");
        assert!(back.confirm, "le mode confirmation");
        assert_eq!(back.started, task.started, "le départ");
        assert_eq!(back.parent, task.parent, "la filiation");
        assert_eq!(back.decisions, task.decisions, "les décisions");
        assert_eq!(back.capture, task.capture, "la capture");
        assert_eq!(back.shot, task.shot, "l'image");
        assert_eq!(back.commit, task.commit, "le commit");
        assert_eq!(back.domain, task.domain, "les domaines");
        assert_eq!(back.nature, task.nature, "la nature");
        assert_eq!(back.goal, task.goal, "le but");
        assert_eq!(back.frontier, task.frontier, "la frontière");
        assert_eq!(back.state.as_str(), task.state.as_str(), "l'état");

        // Et une seconde réécriture ne bouge plus : le fichier est un point
        // fixe, sinon la tâche dérive à chaque changement d'état.
        assert_eq!(render(&back), render(&task), "le rendu est stable");
    }

    /// Une origine inconnue ne s'écrit pas, et une origine égale au parent non
    /// plus — la filiation le dit déjà.
    #[test]
    fn une_origine_absente_ne_laisse_pas_de_lien() {
        let raw = "---\nid: 1\ntitle: sans origine\nstate: en_attente\n---\n\n## Demande\n\nrien\n";
        let task = parse(raw).expect("un en-tête minimal se relit");
        assert_eq!(task.born, "", "pas de ligne `born`, pas d'origine");
        assert!(!render(&task).contains("born:"), "on n'écrit pas un lien vide");
    }

    /// Une tâche d'avant les sujets se relit sans cap, et n'en invente pas un.
    ///
    /// C'est le cas de **toutes celles déjà écrites** : le champ arrive après
    /// elles. S'il fallait migrer les fichiers pour qu'ils restent lisibles, on
    /// aurait ajouté une dette au lieu d'un lien.
    #[test]
    fn une_tache_sans_sujet_reste_lisible() {
        let raw = "---\nid: 1\ntitle: sans cap\nstate: en_attente\n---\n\n## Demande\n\nrien\n";
        let task = parse(raw).expect("un en-tête sans `subject` se relit");
        assert_eq!(task.subject, "", "pas de ligne `subject`, pas de cap");
        assert!(
            !render(&task).contains("subject:"),
            "on n'écrit pas un rattachement vide"
        );
    }
}
