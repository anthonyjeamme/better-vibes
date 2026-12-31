//! Le veilleur : « y a-t-il du nouveau ? », sans lancer d'IA.
//!
//! Toute source parle le même contrat :
//!
//! - `GET <url>/inbox?since=<date>` → `{ hasNew, items?: [{ id, type, title,
//!   url, createdAt, summary? }] }` ;
//! - `POST <url>/claim` `{ id }` → l'item est pris, il ne revient plus. Déjà
//!   pris : 409, ou `{ claimed: false }`.
//!
//! La clé part en `Authorization: Bearer`, et nulle part ailleurs.
//!
//! **Noté, pris, confié** — écrit sur le disque avant chaque pas
//! (`inboxes.json`, dans les réglages de l'application). Coupé entre deux, on
//! reprend au même endroit. Le seul doute est un claim parti dont on n'a pas lu
//! la réponse : refusé au second essai, c'est que le premier avait réussi.
//!
//! **Un même `id` peut revenir**, avec une date plus récente : une tâche confiée
//! de nouveau. On reconnaît donc un item à son `id` et à sa date.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::agentfile::{self, Source, Whole};
use crate::crew;
use crate::held::held;
use crate::projects::SharedStore;

/// Le temps que la fenêtre de service et le pont soient debout.
const FIRST: Duration = Duration::from_secs(45);
const TICK: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(20);
const MINUTE: i64 = 60_000;
/// Une source muette depuis ce temps : l'humain l'apprend.
const TELL_AFTER: i64 = 30 * MINUTE;
const MAX_WAIT: i64 = 30 * MINUTE;
/// On redemande un jour avant le dernier item : une source ne rend rien de plus
/// ancien que `since`, et un item peut arriver après sa date. Ce qu'on a déjà vu
/// s'écarte tout seul (`seen`).
const OVERLAP: i64 = 1440 * MINUTE;
const SEEN: usize = 1000;
const BODY: u64 = 1024 * 1024;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Box_ {
    since: String,
    last_poll: i64,
    next_poll: i64,
    failures: u32,
    failing_since: i64,
    error: String,
    told: bool,
    queue: Vec<Waiting>,
    seen: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Waiting {
    /// L'item entier, tel que la source l'a donné : ses champs à elle servent à
    /// l'agent.
    item: Value,
    conversation: String,
    /// Un claim est parti.
    tried: bool,
    claimed: bool,
}

type Boxes = BTreeMap<String, Box_>;

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(&dir);
    Ok(dir.join("inboxes.json"))
}

fn load(app: &AppHandle) -> Result<Boxes, String> {
    match std::fs::read_to_string(path(app)?) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("inboxes.json illisible : {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Boxes::new()),
        Err(e) => Err(format!("inboxes.json illisible : {e}")),
    }
}

fn save(app: &AppHandle, all: &Boxes) -> Result<(), String> {
    let body = serde_json::to_string_pretty(all).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(path(app)?, body).map_err(|e| format!("inboxes.json : {e}"))
}

pub fn start(app: AppHandle) {
    crew::recover(&app);
    std::thread::spawn(move || {
        // Le banc d'essai (`crew.e2e.cjs`) n'attend pas. Absent de la version publiée.
        let quick = cfg!(debug_assertions) && std::env::var_os("BV_WATCH_NOW").is_some();
        std::thread::sleep(if quick { TICK } else { FIRST });
        loop {
            // Une faute dans un passage ne doit pas éteindre le veilleur.
            let round = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                crew::tick(&app);
                if let Err(e) = watch(&app) {
                    log::error!("[veilleur] {e}");
                }
            }));
            if round.is_err() {
                log::error!("[veilleur] un passage a échoué, le suivant reprend");
            }
            std::thread::sleep(TICK);
        }
    });
}

/// Les agents validés et activés d'un projet.
fn ready(app: &AppHandle, project: &str) -> Vec<Whole> {
    let store = app.state::<SharedStore>();
    let Ok(root) = crate::projects::root_of(&store, project) else { return vec![] };
    if !root.join(agentfile::DIR).is_dir() {
        return vec![];
    }
    agentfile::all(&root)
        .into_iter()
        .flatten()
        .filter(|c| c.enabled)
        .filter_map(|c| agentfile::whole(&store, project, c).ok())
        .filter(|w| agentfile::approved(app, project, w))
        .collect()
}

fn watch(app: &AppHandle) -> Result<(), String> {
    let projects: Vec<String> =
        held(&app.state::<SharedStore>()).sorted().into_iter().map(|p| p.id.clone()).collect();
    for project in projects {
        let mut taken: Vec<String> = vec![];
        for w in ready(app, &project) {
            for s in &w.sources {
                // Une source ne réveille qu'un agent : le premier, par nom.
                if taken.contains(&s.name) {
                    continue;
                }
                taken.push(s.name.clone());
                one(app, &project, &w, s)?;
            }
        }
    }
    Ok(())
}

fn one(app: &AppHandle, project: &str, w: &Whole, s: &Source) -> Result<(), String> {
    let name = format!("{project}/{}", s.name);
    let mut all = load(app)?;
    let mut b = all.remove(&name).unwrap_or_default();
    if b.since.is_empty() {
        b.since = stamp(crew::now() - 5 * MINUTE);
    }
    let mut keep = |b: &Box_| {
        all.insert(name.clone(), b.clone());
        save(app, &all)
    };

    let at = crew::now();
    // Une horloge reculée ne doit pas endormir le veilleur.
    if at >= b.next_poll || b.next_poll > at + 1440 * MINUTE {
        let answer = key(project, s).and_then(|k| ask(s, &k, &b.since));
        settle(&mut b, answer, s.every_minutes as i64 * MINUTE, at);
        keep(&b)?;
        if !b.told && b.failing_since > 0 && at - b.failing_since >= TELL_AFTER {
            let text = format!("Le veilleur n'arrive plus à lire « {} » depuis {} minutes : {}. Il continue d'essayer.", s.name, (at - b.failing_since) / MINUTE, b.error);
            crew::notice(app, project, &format!("Veilleur : {} ne répond pas", s.name), &text)?;
            b.told = true;
            keep(&b)?;
        }
    }

    while !b.queue.is_empty() {
        let (busy, today) = crew::load_of(app, project, &w.card.id)?;
        if !b.queue[0].claimed && (busy >= w.card.max_parallel || today >= w.card.max_per_day) {
            break;
        }
        if !b.queue[0].claimed {
            let again = b.queue[0].tried;
            b.queue[0].tried = true;
            keep(&b)?;
            let id = b.queue[0].item["id"].as_str().unwrap_or_default().to_string();
            match key(project, s).and_then(|k| claim(s, &k, &id)) {
                Ok(true) => b.queue[0].claimed = true,
                Ok(false) if again => b.queue[0].claimed = true,
                // Pris par quelqu'un d'autre, ou plus d'actualité.
                Ok(false) => {
                    b.queue.remove(0);
                    keep(&b)?;
                    continue;
                }
                Err(e) => {
                    settle(&mut b, Err(e), s.every_minutes as i64 * MINUTE, at);
                    keep(&b)?;
                    break;
                }
            }
            keep(&b)?;
        }
        let q = &b.queue[0];
        let title = crew::short(q.item["title"].as_str().unwrap_or(&w.card.name), 60);
        crew::enlist(app, project, &q.conversation, w, &title, crew::first_prompt(&w.card.instructions, &s.name, &q.item))?;
        b.queue.remove(0);
        keep(&b)?;
    }
    Ok(())
}

/// Range la réponse d'une source : ce qui est neuf en file, ou l'échec compté.
fn settle(b: &mut Box_, answer: Result<Vec<Value>, String>, every: i64, at: i64) {
    b.last_poll = at;
    match answer {
        Ok(items) => {
            b.failures = 0;
            b.failing_since = 0;
            b.error.clear();
            b.told = false;
            let before = b.queue.len();
            let mut latest = None;
            for item in items {
                let created = item["createdAt"].as_str().and_then(millis);
                let mark = format!("{}@{}", item["id"].as_str().unwrap_or_default(), item["createdAt"].as_str().unwrap_or_default());
                latest = latest.max(created);
                if b.seen.contains(&mark) {
                    continue;
                }
                b.seen.push(mark);
                b.queue.push(Waiting { item, conversation: crew::fresh_id('a'), tried: false, claimed: false });
            }
            let extra = b.seen.len().saturating_sub(SEEN);
            b.seen.drain(..extra);
            // **La date n'avance qu'une fois la source vidée** : une réponse
            // peut être coupée (cinquante items, disons), et on ne sait pas
            // lesquels manquent.
            if b.queue.len() == before {
                if let Some(t) = latest.map(|t| t - OVERLAP).filter(|t| millis(&b.since).is_none_or(|s| *t > s)) {
                    b.since = stamp(t);
                }
            }
            b.next_poll = at + every;
        }
        Err(e) => {
            b.failures += 1;
            if b.failing_since == 0 {
                b.failing_since = at;
            }
            b.error = e;
            b.next_poll = at + (every << b.failures.min(5)).min(MAX_WAIT).max(every);
        }
    }
}

fn millis(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

fn stamp(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339_opts(SecondsFormat::Millis, true)
}

// ─── Parler à la source ──────────────────────────────────────────────────────

fn key(project: &str, s: &Source) -> Result<String, String> {
    crate::secrets::read(project, &agentfile::slot(&s.key))
        .map_err(|_| format!("la clé « {} » n'est pas dans les réglages du projet", s.key))
}

/// Sans suivre de redirection : la clé irait avec.
fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .timeout_global(Some(TIMEOUT))
        .build()
        .into()
}

fn body(r: &mut ureq::http::Response<ureq::Body>) -> Result<Value, String> {
    let raw = r.body_mut().with_config().limit(BODY).read_to_string().map_err(|e| format!("réponse illisible ({e})"))?;
    serde_json::from_str(&raw).map_err(|_| "la réponse n'est pas du JSON".into())
}

/// Ce qui attend. Un item sans `id` ou sans date lisible ferait boucler : la
/// réponse entière est refusée, et ça se voit.
fn ask(s: &Source, key: &str, since: &str) -> Result<Vec<Value>, String> {
    let mut r = http()
        .get(format!("{}/inbox", s.url.trim_end_matches('/')))
        .query("since", since)
        .header("Authorization", format!("Bearer {key}"))
        .header("Accept", "application/json")
        .call()
        .map_err(|e| format!("injoignable ({e})"))?;
    let code = r.status().as_u16();
    if code != 200 {
        return Err(refusal(code));
    }
    let v = body(&mut r)?;
    let has = v["hasNew"].as_bool().ok_or("la réponse n'a pas de `hasNew`")?;
    let items = v["items"].as_array().cloned().unwrap_or_default();
    if !has {
        return Ok(vec![]);
    }
    if items.iter().any(|i| i["id"].as_str().is_none_or(str::is_empty) || i["createdAt"].as_str().and_then(millis).is_none()) {
        return Err("un item n'a pas d'`id` ou de `createdAt` lisible".into());
    }
    Ok(items)
}

fn claim(s: &Source, key: &str, id: &str) -> Result<bool, String> {
    let mut r = http()
        .post(format!("{}/claim", s.url.trim_end_matches('/')))
        .header("Authorization", format!("Bearer {key}"))
        .header("Content-Type", "application/json")
        .send(json!({ "id": id }).to_string())
        .map_err(|e| format!("claim : injoignable ({e})"))?;
    match r.status().as_u16() {
        204 => Ok(true),
        200 | 201 => Ok(body(&mut r).ok().and_then(|v| v["claimed"].as_bool()).unwrap_or(true)),
        404 | 409 | 410 => Ok(false),
        code => Err(format!("claim : {}", refusal(code))),
    }
}

fn refusal(code: u16) -> String {
    match code {
        401 | 403 => format!("clé refusée ({code})"),
        _ => format!("réponse {code}"),
    }
}

/// Pour `agents_status` : ce que le veilleur sait d'une source.
pub fn status(app: &AppHandle, project: &str, source: &str) -> Value {
    let b = load(app).ok().and_then(|mut a| a.remove(&format!("{project}/{source}"))).unwrap_or_default();
    json!({
        "lastPoll": (b.last_poll > 0).then(|| stamp(b.last_poll)),
        "nextPoll": (b.next_poll > 0).then(|| stamp(b.next_poll)),
        "waiting": b.queue.len(),
        "error": b.error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, at: &str) -> Value {
        json!({ "id": id, "type": "mention", "title": "T", "url": "", "createdAt": at })
    }

    #[test]
    fn un_item_ne_s_ajoute_qu_une_fois_et_revient_s_il_est_plus_recent() {
        let mut b = Box_ { since: stamp(0), ..Default::default() };
        let one = item("a", "2026-01-01T10:00:00Z");
        settle(&mut b, Ok(vec![one.clone()]), MINUTE, 1000);
        assert_eq!((b.queue.len(), b.since.as_str()), (1, stamp(0).as_str()), "la date attend que ce soit vidé");
        settle(&mut b, Ok(vec![one]), MINUTE, 2000);
        assert_eq!(b.queue.len(), 1);
        assert_eq!(b.since, "2025-12-31T10:00:00.000Z");
        settle(&mut b, Ok(vec![item("a", "2026-01-01T11:00:00+00:00")]), MINUTE, 3000);
        assert_eq!(b.queue.len(), 2, "confié de nouveau");
        assert!(crew::is_member(&b.queue[0].conversation));
    }

    #[test]
    fn une_panne_espace_les_essais_puis_s_oublie() {
        let mut b = Box_::default();
        for n in 0..12 {
            settle(&mut b, Err("x".into()), MINUTE, n);
        }
        assert_eq!(b.next_poll, 11 + 30 * MINUTE);
        settle(&mut b, Err("x".into()), 60 * MINUTE, 0);
        assert_eq!(b.next_poll, 60 * MINUTE, "jamais plus souvent que demandé");
        settle(&mut b, Ok(vec![]), MINUTE, 100);
        assert_eq!((b.failures, b.failing_since, b.next_poll), (0, 0, 100 + MINUTE));
    }

    /// Une source de poche, pour le contrat tel qu'il passe sur le réseau.
    fn source(answers: Vec<(u16, &'static str)>) -> (Source, std::thread::JoinHandle<Vec<String>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let t = std::thread::spawn(move || {
            answers
                .into_iter()
                .map(|(code, text)| {
                    let mut r = server.recv().unwrap();
                    let mut sent = String::new();
                    r.as_reader().read_to_string(&mut sent).unwrap();
                    let auth = r.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.to_string());
                    let line = format!("{} {} {} {sent}", r.method(), r.url(), auth.unwrap_or_default());
                    r.respond(tiny_http::Response::from_string(text).with_status_code(code)).unwrap();
                    line
                })
                .collect()
        });
        (Source { name: "s".into(), url, key: "k".into(), every_minutes: 1 }, t)
    }

    #[test]
    fn le_contrat() {
        let (s, t) = source(vec![
            (200, r#"{"hasNew":true,"items":[{"id":"a:1","createdAt":"2026-01-01T10:00:00Z","taskId":"7"}]}"#),
            (200, r#"{"hasNew":false}"#),
            (401, "{}"),
            (302, ""),
            (200, r#"{"hasNew":true,"items":[{"id":"a:1"}]}"#),
            (200, r#"{"claimed":true}"#),
            (200, r#"{"claimed":false}"#),
            (409, "{}"),
            (500, ""),
        ]);
        let since = "2026-01-01T09:00:00.000Z";
        assert_eq!(ask(&s, "k", since).unwrap()[0]["taskId"], "7", "les champs en plus restent");
        assert!(ask(&s, "k", since).unwrap().is_empty());
        assert!(ask(&s, "k", since).unwrap_err().contains("clé refusée"));
        assert!(ask(&s, "k", since).is_err(), "une redirection ne se suit pas");
        assert!(ask(&s, "k", since).unwrap_err().contains("createdAt"));
        assert!(claim(&s, "k", "a:1").unwrap());
        assert!(!claim(&s, "k", "a:1").unwrap());
        assert!(!claim(&s, "k", "a:1").unwrap());
        assert!(claim(&s, "k", "a:1").is_err());
        let seen = t.join().unwrap();
        assert!(seen[0].starts_with("GET /inbox?since=2026-01-01T09"), "{}", seen[0]);
        assert_eq!(seen[5], r#"POST /claim Bearer k {"id":"a:1"}"#);
    }
}
