//! Le contrat commun : ce que tout fournisseur sait faire, et ce que
//! l'application lui fournit en échange.
//!
//! Trois côtés :
//! - [`Provider`] démarre une session (neuve, reprise ou bifurquée) ;
//! - [`Session`] est la session qui tourne : on lui écrit, on l'arrête, on
//!   répond à ses questions ;
//! - [`Host`] est l'application vue de la session : elle reçoit les
//!   événements et tranche les autorisations selon les règles du projet.
//!
//! Rien ici ne bloque plus que le temps d'une requête : un tour se termine par
//! un canal, pas par un retour de fonction.

use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::mpsc::Receiver;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::event::{ConfigOption, Event, Permission, SlashCommand, TurnOutcome};

/// Ce que l'application décide d'une demande d'autorisation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Oui, sans demander : le projet a dit de laisser faire.
    Grant,
    /// Non : une règle du projet l'interdit (un `git push` au shell, un
    /// service déclaré lancé à la main).
    Refuse,
    /// L'humain tranche. L'application a déjà montré la demande ; la réponse
    /// reviendra par [`Session::answer_permission`].
    Ask,
}

/// L'application, telle que la session la voit. Une par conversation.
pub trait Host: Send + Sync + 'static {
    fn event(&self, event: Event);
    /// Identifiant du tour pour séparer les textes qui arrivent entrelacés.
    fn turn_text(&self, _id: &str, text: String, _spontaneous: bool) {
        self.event(Event::Text { text });
    }
    /// Le flux du fournisseur fait foi, même sans appel à prompt.
    fn turn_started(&self, _spontaneous: bool) {}
    fn turn_finished(&self, _outcome: &TurnOutcome, _text: &str, _spontaneous: bool) {}
    /// Tranche une demande. [`Verdict::Grant`] seulement si une des options
    /// dit oui ; [`Verdict::Ask`] après avoir montré la demande à l'humain.
    fn permission(&self, request: &Permission) -> Verdict;
    /// Un serveur MCP demande quelque chose à l'humain (format MCP standard :
    /// `message`, `requestedSchema`…). `Some(réponse)` pour répondre tout de
    /// suite, `None` quand l'humain a été saisi — sa réponse reviendra par
    /// [`Session::answer_elicitation`].
    fn elicitation(&self, request_id: i64, params: &Value) -> Option<Value>;
    /// Le processus de l'agent s'est arrêté, qu'on l'ait voulu ou non.
    fn closed(&self);
    /// Le projet a dit de laisser faire, **maintenant** : relu à chaque tour
    /// par un fournisseur qui fixe ses autorisations au départ du tour.
    fn trusted(&self) -> bool;
}

/// Ce que l'application sait faire des processus et que la brique ne doit pas
/// réinventer : isoler l'arbre d'un agent, et le tuer en entier.
pub trait Procs: Send + Sync + 'static {
    fn prepare(&self, cmd: &mut Command);
    fn adopt(&self, child: &Child);
    /// Tue l'arbre entier. Peut prendre du temps : appelé hors de tout verrou.
    fn kill(&self, child: Child);
}

/// Un serveur MCP à brancher sur la session.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct McpServer {
    pub name: String,
    pub transport: McpTransport,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum McpTransport {
    Http {
        url: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
    },
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: Vec<(String, String)>,
    },
}

/// D'où part la session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resume {
    /// Une session à nous, qu'on rouvre.
    Load(String),
    /// La session d'une autre conversation, dont on prend l'histoire sans y
    /// toucher : la nouvelle a son propre identifiant.
    Fork(String),
}

/// Tout ce qu'il faut pour démarrer.
#[derive(Debug, Clone)]
pub struct Start {
    /// Le dossier où l'agent travaille.
    pub cwd: String,
    /// La limite des fichiers qu'on lui sert : la racine du projet, même quand
    /// il travaille dans un sous-dossier.
    pub root: String,
    pub resume: Option<Resume>,
    pub mcp: Vec<McpServer>,
    /// Les réglages retenus (`model`, `effort`…), reposés dans l'ordre.
    pub config: Vec<(String, String)>,
    /// Une session jetable (agent ponctuel) : rien n'est gardé sur le disque,
    /// et elle n'apparaîtra pas dans les sessions à reprendre.
    pub ephemeral: bool,
    /// Les seuls outils du moteur qu'elle reçoit, et les seuls serveurs `mcp`.
    /// `None` : tout, comme d'habitude. Codex ne sait pas le faire : l'atelier
    /// ne le lui demande pas.
    pub only: Option<Vec<String>>,
}

/// Une session démarrée.
pub struct Started {
    pub session: Arc<dyn Session>,
    /// Reprise d'une session existante, plutôt que neuve.
    pub resumed: bool,
    /// La session rouverte s'était arrêtée en plein tour.
    pub interrupted: bool,
    pub config: Vec<ConfigOption>,
    pub commands: Vec<SlashCommand>,
    /// On peut glisser un message dans un tour en cours.
    pub steer: bool,
    /// La session demandée n'a pas pu être rouverte et une **neuve** a pris sa
    /// place : `fork` (bifurquer depuis une autre conversation) ou `load` (la
    /// sienne, introuvable). L'écran le dit plutôt que de laisser croire que
    /// l'agent se souvient.
    pub lost: Option<&'static str>,
}

/// La réponse à un message glissé en cours de tour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Steered {
    /// Il est entré dans le tour.
    Injected,
    /// Aucun tour ne tourne : il faut l'envoyer comme un message ordinaire.
    PromptRequired,
}

pub trait Session: Send + Sync + 'static {
    /// L'identifiant de la session chez le fournisseur : c'est lui qu'on
    /// retient pour la rouvrir.
    fn session_id(&self) -> String;
    /// Lance un tour. Rend la main dès que le fournisseur l'a pris ; la fin
    /// arrive sur le canal.
    ///
    /// `context` part devant le message, à part : le fournisseur le range
    /// comme il peut, mais ne le mélange pas à ce que l'humain a tapé.
    fn prompt(&self, context: Option<&str>, text: &str) -> Result<Receiver<TurnOutcome>, String>;
    fn steer(&self, text: &str) -> Result<Steered, String>;
    /// Interrompt le tour en cours. N'attend pas sa fin.
    fn cancel(&self) -> Result<(), String>;
    /// Change un réglage ; rend la liste à jour, qui seule fait foi.
    fn set_config(&self, id: &str, value: &str) -> Result<Vec<ConfigOption>, String>;
    fn answer_permission(&self, request_id: i64, option_id: Option<&str>) -> Result<(), String>;
    fn answer_elicitation(&self, request_id: i64, result: Value) -> Result<(), String>;
    fn alive(&self) -> bool;
    /// Un tour ou une requête attend une réponse : la session ne se recycle
    /// pas tant que c'est vrai.
    fn busy(&self) -> bool;
    /// Arrête le processus. Ne bloque pas.
    fn kill(&self);
    /// Arrête le processus **et attend qu'il soit mort** : pour la fermeture
    /// de l'application, qui n'attendra pas un fil détaché.
    fn kill_now(&self);
    /// On a cessé d'attendre le tour en cours (il est resté muet trop
    /// longtemps) : la session ne doit plus se croire occupée par lui.
    fn forget_turn(&self);
    /// La dernière fois qu'on a entendu l'agent, en millisecondes de
    /// [`crate::clock::ticks`].
    fn last_heard(&self) -> i64;
    /// Compte comme une activité (rouvrir l'onglet, lui écrire).
    fn touch(&self);
}

/// Ce qu'un fournisseur sait faire avant d'avoir une session.
pub trait Provider: Send + Sync {
    /// `claude`, `codex`… C'est ce qu'on retient avec la session.
    fn id(&self) -> &'static str;
    fn start(&self, spec: Start, host: Arc<dyn Host>) -> Result<Started, String>;
}

/// Où trouver un programme : l'exécutable, et ce qui le précède quand il
/// passe par un lanceur (`node script.js`).
#[derive(Debug, Clone)]
pub struct Launcher {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

impl Launcher {
    pub fn command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        cmd.args(&self.args);
        for (k, v) in &self.env {
            cmd.env(k, v);
        }
        cmd
    }
}

/// Un seul propriétaire du texte et de la fin, y compris si le processus meurt.
/// Le canal ne sert qu'à l'appelant de prompt, jamais à ordonner les événements.
pub(crate) struct TurnSink {
    host: Arc<dyn Host>,
    tx: Option<std::sync::mpsc::Sender<TurnOutcome>>,
    text: String,
    finished: bool,
}

impl TurnSink {
    pub fn new(host: &Arc<dyn Host>, tx: Option<std::sync::mpsc::Sender<TurnOutcome>>) -> Self {
        host.turn_started(tx.is_none());
        Self { host: host.clone(), tx, text: String::new(), finished: false }
    }

    pub fn spontaneous(&self) -> bool {
        self.tx.is_none()
    }

    pub fn empty(&self) -> bool {
        self.text.is_empty()
    }

    pub fn record(&mut self, event: &Event) {
        if let Event::Text { text } = event {
            self.text.push_str(text);
        }
    }

    pub fn finish(mut self, outcome: TurnOutcome) {
        self.finished = true;
        self.host.turn_finished(&outcome, &self.text, self.spontaneous());
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(outcome);
        }
    }
}

impl Drop for TurnSink {
    fn drop(&mut self) {
        if !self.finished {
            self.host.turn_finished(&Err(Value::from("agent déconnecté")), &self.text, self.spontaneous());
        }
    }
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct TurnLog {
    pub starts: std::sync::Mutex<Vec<bool>>,
    pub ends: std::sync::Mutex<Vec<(bool, String, TurnOutcome)>>,
}

#[cfg(test)]
impl Host for TurnLog {
    fn turn_started(&self, spontaneous: bool) {
        self.starts.lock().unwrap().push(spontaneous);
    }
    fn turn_finished(&self, outcome: &TurnOutcome, text: &str, spontaneous: bool) {
        self.ends.lock().unwrap().push((spontaneous, text.into(), outcome.clone()));
    }
    fn event(&self, _: Event) {}
    fn permission(&self, _: &Permission) -> Verdict { Verdict::Ask }
    fn elicitation(&self, _: i64, _: &Value) -> Option<Value> { None }
    fn closed(&self) {}
    fn trusted(&self) -> bool { false }
}
