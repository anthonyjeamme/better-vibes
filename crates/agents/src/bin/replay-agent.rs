//! Un faux agent qui rejoue une session enregistrée.
//!
//! `replay-agent <bande.ndjson> [segment]`
//!
//! Une bande peut porter plusieurs processus (un agent qui tombe puis qu'on
//! rouvre) : chacun commence par `{"dir":"start"}`, et `segment` dit lequel
//! jouer (0 par défaut). Un argument `app-server` (ce que la brique ajoute
//! pour Codex) est ignoré.
//!
//! La bande vient de `BV_AGENTS_TAPE` (voir `rpc::Tape`) : une ligne par
//! message, `{"dir":"out","frame":…}` pour ce que le client a envoyé,
//! `{"dir":"in","frame":…}` pour ce que l'agent a répondu. Ce programme tient
//! le rôle de l'agent : il **attend** chaque message `out` du client, dans
//! l'ordre, et **émet** les messages `in` qui le suivent.
//!
//! - Un message attendu se reconnaît à sa méthode ; une réponse, à
//!   l'identifiant de la demande à laquelle elle répond **et à son contenu**
//!   (une autorisation refusée doit rester refusée). Le reste des demandes
//!   (chemins, textes, identifiants de fil) peut changer d'une exécution à
//!   l'autre.
//! - Les identifiants des demandes du client sont recopiés : la réponse
//!   enregistrée sous l'identifiant 7 repart sous celui que le client a
//!   vraiment donné.
//! - `{"dir":"exit","code":N}` arrête le faux agent net : c'est un plantage.
//! - Un message inattendu fait échouer le rejeu (code 3) en disant lequel —
//!   c'est le test qui casse, et il doit dire pourquoi.
//!
//! À la fin de la bande, il reste à l'écoute sans rien dire, comme un agent au
//! repos, jusqu'à ce qu'on ferme son entrée.

use std::collections::HashMap;
use std::io::{BufRead, Write};

use serde_json::Value;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).filter(|a| a != "app-server").collect();
    let path = args.first().expect("replay-agent <bande.ndjson> [segment]");
    // `seq:<fichier>` : chaque lancement joue le segment suivant, compté dans
    // ce fichier — pour une session qui relance son agent elle-même (une
    // reprise ratée qui repart dans un nouveau processus).
    let segment: usize = match args.get(1) {
        Some(a) if a.starts_with("seq:") => {
            let counter = &a[4..];
            let n: usize = std::fs::read_to_string(counter).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let _ = std::fs::write(counter, (n + 1).to_string());
            n
        }
        a => a.and_then(|s| s.parse().ok()).unwrap_or(0),
    };
    let raw = std::fs::read_to_string(path).expect("bande illisible");
    let all: Vec<Value> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("ligne de bande illisible"))
        .collect();
    // Les segments, un par processus enregistré.
    let mut segments: Vec<Vec<Value>> = vec![];
    for e in all {
        if e["dir"] == "start" || segments.is_empty() {
            segments.push(vec![]);
        }
        if e["dir"] != "start" {
            segments.last_mut().unwrap().push(e);
        }
    }
    let tape = segments.get(segment).cloned().unwrap_or_default();

    let stdin = std::io::stdin();
    let mut lines = stdin.lock().lines();
    let stdout = std::io::stdout();
    // Identifiant enregistré → identifiant donné cette fois-ci.
    let mut ids: HashMap<String, Value> = HashMap::new();

    for (n, entry) in tape.iter().enumerate() {
        let frame = &entry["frame"];
        match entry["dir"].as_str() {
            Some("out") => {
                let Some(Ok(line)) = lines.next() else {
                    eprintln!("[replay] entrée fermée avant le message attendu n°{n} : {frame}");
                    std::process::exit(4);
                };
                let got: Value = match serde_json::from_str(line.trim()) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("[replay] ligne illisible du client : {e}");
                        std::process::exit(3);
                    }
                };
                if !matches(frame, &got) {
                    eprintln!("[replay] message n°{n} inattendu.\n  attendu : {frame}\n  reçu    : {got}");
                    std::process::exit(3);
                }
                if let (Some(want), Some(have)) = (frame.get("id"), got.get("id")) {
                    if frame.get("method").is_some() {
                        ids.insert(want.to_string(), have.clone());
                    }
                }
            }
            Some("in") => {
                let mut out = frame.clone();
                // Une réponse part sous l'identifiant que le client a donné.
                if out.get("method").is_none() {
                    if let Some(id) = out.get("id").map(Value::to_string) {
                        if let Some(real) = ids.get(&id) {
                            out["id"] = real.clone();
                        }
                    }
                }
                let mut w = stdout.lock();
                let _ = writeln!(w, "{out}");
                let _ = w.flush();
            }
            Some("exit") => {
                std::process::exit(entry["code"].as_i64().unwrap_or(1) as i32);
            }
            other => {
                eprintln!("[replay] direction inconnue : {other:?}");
                std::process::exit(3);
            }
        }
    }

    // Fin de bande : un agent au repos, qui ne meurt que si on le ferme.
    for _ in lines {}
}

/// Le client a-t-il envoyé ce que la bande attend ?
fn matches(want: &Value, got: &Value) -> bool {
    match want.get("method").and_then(Value::as_str) {
        Some(m) => got.get("method").and_then(Value::as_str) == Some(m),
        // Une réponse à une demande de l'agent : même identifiant (l'agent a
        // donné le sien, rejoué tel quel) **et même contenu**. C'est là que se
        // joue une autorisation : un refus devenu accord doit casser le rejeu.
        None => {
            got.get("method").is_none()
                && got.get("id") == want.get("id")
                && got.get("result") == want.get("result")
                && got.get("error").is_some() == want.get("error").is_some()
        }
    }
}
