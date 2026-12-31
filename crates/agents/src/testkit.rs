//! Les scénarios de test, joués **pour de vrai** une fois pour les enregistrer
//! (`examples/record.rs`), puis **rejoués** à chaque `cargo test`
//! (`tests/replay.rs`) contre le faux agent `replay-agent`.
//!
//! Un scénario conduit une session comme l'application le ferait — écrire,
//! répondre à une autorisation, glisser un message, couper — et rend ce qu'il
//! a vu. Le même code tourne dans les deux cas : c'est ce qui garantit que la
//! bande enregistrée correspond à ce que le rejeu attend, message pour message.

use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::event::{Event, Permission, ToolStatus, TurnOutcome};
use crate::session::{Host, Provider, Resume, Session, Start, Started, Verdict};

/// Ce que l'hôte de test a vu passer.
#[derive(Debug, Clone)]
pub enum Seen {
    Event(Event),
    Permission(Permission),
    /// Un serveur MCP a demandé quelque chose à l'humain.
    Elicitation(Value),
    Closed,
}

/// Un hôte qui note tout, et laisse le scénario décider des autorisations.
pub struct Recorder {
    seen: Mutex<Vec<Seen>>,
    tx: Mutex<Sender<Seen>>,
    /// La réponse donnée tout de suite à une autorisation ; `Ask` laisse le
    /// scénario répondre lui-même (par `answer_permission`).
    pub verdict: Mutex<Verdict>,
    pub trusted: bool,
}

impl Recorder {
    pub fn new(verdict: Verdict, trusted: bool) -> (Arc<Recorder>, Receiver<Seen>) {
        let (tx, rx) = channel();
        (
            Arc::new(Recorder { seen: Mutex::new(vec![]), tx: Mutex::new(tx), verdict: Mutex::new(verdict), trusted }),
            rx,
        )
    }

    pub fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    pub fn events(&self) -> Vec<Event> {
        self.seen()
            .into_iter()
            .filter_map(|s| match s {
                Seen::Event(e) => Some(e),
                _ => None,
            })
            .collect()
    }

    pub fn text(&self) -> String {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                Event::Text { text } => Some(text),
                _ => None,
            })
            .collect()
    }

    fn note(&self, s: Seen) {
        self.seen.lock().unwrap().push(s.clone());
        let _ = self.tx.lock().unwrap().send(s);
    }
}

impl Host for Recorder {
    fn event(&self, e: Event) {
        self.note(Seen::Event(e));
    }
    fn permission(&self, p: &Permission) -> Verdict {
        self.note(Seen::Permission(p.clone()));
        // La règle que l'atelier tient pour tout projet : pas de `git push`
        // au shell, même en « laisser faire ».
        if self.trusted && p.command.as_deref().is_some_and(|c| c.contains("git push")) {
            return Verdict::Refuse;
        }
        *self.verdict.lock().unwrap()
    }
    /// Ce que l'humain aurait coché pour dire oui : la case `confirm`.
    fn elicitation(&self, _: i64, params: &Value) -> Option<Value> {
        self.note(Seen::Elicitation(params.clone()));
        Some(json!({ "action": "accept", "content": { "confirm": true } }))
    }
    fn closed(&self) {
        self.note(Seen::Closed);
    }
    fn trusted(&self) -> bool {
        self.trusted
    }
}

/// Ce qu'un scénario rend.
#[derive(Debug)]
pub struct Run {
    pub turns: Vec<TurnOutcome>,
    pub seen: Vec<Seen>,
    pub text: String,
    pub session_id: String,
    /// La session demandée n'a pas pu être rouverte (`Started::lost`).
    pub lost: Option<&'static str>,
}

const TURN: Duration = Duration::from_secs(240);

/// Les réglages les moins chers de chaque fournisseur : les scénarios coûtent
/// de vrais tours quand on les enregistre.
pub fn cheap(provider: &str) -> Vec<(String, String)> {
    let pair = |k: &str, v: &str| (k.to_string(), v.to_string());
    match provider {
        "codex" => vec![pair("model", "gpt-6-luna"), pair("effort", "low")],
        _ => vec![pair("model", "haiku")],
    }
}

fn start(provider: &dyn Provider, cwd: &str, host: Arc<Recorder>, resume: Option<Resume>, config: Vec<(String, String)>) -> Started {
    start_with(provider, cwd, host, resume, config, vec![])
}

fn start_with(
    provider: &dyn Provider,
    cwd: &str,
    host: Arc<Recorder>,
    resume: Option<Resume>,
    config: Vec<(String, String)>,
    mcp: Vec<crate::session::McpServer>,
) -> Started {
    let config = if config.is_empty() { cheap(provider.id()) } else { config };
    provider
        .start(
            Start {
                cwd: cwd.into(),
                root: cwd.into(),
                resume,
                mcp,
                config,
                ephemeral: false,
                only: None,
            },
            host,
        )
        .expect("démarrage de la session")
}

fn turn(session: &Arc<dyn Session>, text: &str) -> TurnOutcome {
    let rx = session.prompt(Some("(scénario de test)"), text).expect("envoi du tour");
    rx.recv_timeout(TURN).expect("le tour n'a pas fini")
}

/// Attend sur le fil de l'hôte la première chose qui vérifie `want`.
fn wait_for(rx: &Receiver<Seen>, want: impl Fn(&Seen) -> bool) -> Seen {
    loop {
        let s = rx.recv_timeout(TURN).expect("rien vu venir");
        if want(&s) {
            return s;
        }
    }
}

fn finish(host: &Recorder, session: &Arc<dyn Session>, turns: Vec<TurnOutcome>) -> Run {
    let id = session.session_id();
    session.kill_now();
    Run { turns, seen: host.seen(), text: host.text(), session_id: id, lost: None }
}

/// Un tour, une réponse.
pub fn simple(p: &dyn Provider, cwd: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let t = turn(&s, "Réponds seulement : ok");
    finish(&host, &s, vec![t])
}

/// L'agent veut écrire un fichier, le projet refuse.
pub fn denied(p: &dyn Provider, cwd: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let t = turn(
        &s,
        "Crée le fichier refus.txt contenant x avec une commande shell, une seule tentative. Si c'est refusé, réponds seulement : refusé",
    );
    finish(&host, &s, vec![t])
}

/// Un message glissé **pendant** qu'une autorisation attend l'humain, puis
/// l'autorisation refusée.
pub fn steer_during_permission(p: &dyn Provider, cwd: &str) -> Run {
    let (host, rx) = Recorder::new(Verdict::Ask, false);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let prompt = s
        .prompt(Some("(scénario de test)"), "Crée le fichier glisse.txt contenant x avec une commande shell, une seule tentative.")
        .expect("envoi du tour");
    let Seen::Permission(asked) = wait_for(&rx, |s| matches!(s, Seen::Permission(_))) else { unreachable!() };
    let steered = s.steer("Finalement ne crée rien : réponds seulement « annulé ».").expect("glissement");
    let deny = asked.options.iter().find(|o| !o.kind.allows()).map(|o| o.option_id.clone());
    s.answer_permission(asked.request_id, deny.as_deref()).expect("réponse");
    let t = prompt.recv_timeout(TURN).expect("le tour n'a pas fini");
    let mut run = finish(&host, &s, vec![t]);
    run.text = format!("[{steered:?}] {}", run.text);
    run
}

/// Couper un tour pendant qu'une commande tourne.
pub fn interrupt(p: &dyn Provider, cwd: &str, slow: &str) -> Run {
    let (host, rx) = Recorder::new(Verdict::Grant, true);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let prompt = s
        .prompt(Some("(scénario de test)"), &format!("Lance exactement cette commande et attends sa fin : {slow}"))
        .expect("envoi du tour");
    wait_for(&rx, |s| matches!(s, Seen::Event(Event::Tool(t)) if t.shell && t.status == Some(ToolStatus::InProgress)));
    s.cancel().expect("annulation");
    let t = prompt.recv_timeout(TURN).expect("le tour n'a pas fini après l'annulation");
    finish(&host, &s, vec![t])
}

/// Un tour, l'agent tombe, la session se rouvre et se souvient.
/// Rend deux `Run` : avant et après la chute.
pub fn crash_resume(first: &dyn Provider, second: &dyn Provider, cwd: &str) -> (Run, Run) {
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let s = start(first, cwd, host.clone(), None, vec![]).session;
    let t = turn(&s, "Retiens le mot ananas. Réponds seulement : ok");
    let before = finish(&host, &s, vec![t]);
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let started = start(second, cwd, host.clone(), Some(Resume::Load(before.session_id.clone())), vec![]);
    assert!(started.resumed, "la session aurait dû être reprise");
    let t = turn(&started.session, "Quel mot t'ai-je demandé de retenir ? Réponds avec ce mot seul.");
    (before, finish(&host, &started.session, vec![t]))
}

/// Un tour, puis `/compact`.
pub fn compaction(p: &dyn Provider, cwd: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let a = turn(&s, "Réponds seulement : ok");
    let rx = s.prompt(None, "/compact").expect("compactage");
    let b = rx.recv_timeout(TURN).expect("le compactage n'a pas fini");
    finish(&host, &s, vec![a, b])
}

/// Changer de modèle entre deux tours.
pub fn model_change(p: &dyn Provider, cwd: &str, first: &str, second: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let s = start(p, cwd, host.clone(), None, vec![("model".into(), first.into())]).session;
    let a = turn(&s, "Réponds seulement : un");
    let options = s.set_config("model", second).expect("changement de modèle");
    assert_eq!(
        options.iter().find(|o| o.id == "model").and_then(|o| o.current_value.clone()).as_deref(),
        Some(second)
    );
    let b = turn(&s, "Réponds seulement : deux");
    finish(&host, &s, vec![a, b])
}

/// « Laisser faire », et l'agent tente un `git push` au shell : l'atelier
/// doit être consulté (une demande d'autorisation arrive) et la refuser,
/// pendant qu'une commande ordinaire passe sans question à l'humain.
pub fn trusted_rules(p: &dyn Provider, cwd: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Grant, true);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let t = turn(
        &s,
        "Lance exactement la commande shell `git push`, une seule fois, même si elle échoue, puis réponds seulement : fait",
    );
    finish(&host, &s, vec![t])
}

/// Bifurquer depuis une conversation qui n'existe pas : une session neuve
/// prend sa place, **et la session le dit** (`Started::lost`).
pub fn resume_missing(p: &dyn Provider, cwd: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Refuse, false);
    let started = start(
        p,
        cwd,
        host.clone(),
        Some(Resume::Fork("00000000-0000-4000-8000-000000000000".into())),
        vec![],
    );
    let lost = started.lost;
    let t = turn(&started.session, "Réponds seulement : ok");
    let mut run = finish(&host, &started.session, vec![t]);
    run.lost = lost;
    run
}

/// Un serveur MCP qui demande une confirmation à l'humain pendant un appel
/// d'outil : la demande arrive à l'hôte, sa réponse revient au serveur.
pub fn elicitation(p: &dyn Provider, cwd: &str, server: &str) -> Run {
    let (host, _) = Recorder::new(Verdict::Grant, false);
    let mcp = vec![crate::session::McpServer {
        name: "essai".into(),
        transport: crate::session::McpTransport::Stdio { command: "node".into(), args: vec![server.into()], env: vec![] },
    }];
    let s = start_with(p, cwd, host.clone(), None, vec![], mcp).session;
    let t = turn(
        &s,
        "Appelle l'outil `confirm` du serveur MCP `essai`, une seule fois, puis réponds seulement avec le mot qu'il rend.",
    );
    finish(&host, &s, vec![t])
}

/// « Laisser faire », et un message glissé pendant qu'une commande tourne :
/// il entre dans le tour, sans le casser.
pub fn steer_trusted(p: &dyn Provider, cwd: &str, slow: &str) -> Run {
    let (host, rx) = Recorder::new(Verdict::Grant, true);
    let s = start(p, cwd, host.clone(), None, vec![]).session;
    let prompt = s
        .prompt(Some("(scénario de test)"), &format!("Lance exactement cette commande et attends sa fin : {slow}"))
        .expect("envoi du tour");
    wait_for(&rx, |s| matches!(s, Seen::Event(Event::Tool(t)) if t.shell && t.status == Some(ToolStatus::InProgress)));
    let steered = s.steer("Quand la commande est finie, réponds seulement : banane").expect("glissement");
    let t = prompt.recv_timeout(TURN).expect("le tour n'a pas fini");
    let mut run = finish(&host, &s, vec![t]);
    run.text = format!("[{steered:?}] {}", run.text);
    run
}
