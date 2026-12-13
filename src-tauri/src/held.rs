//! Prendre un verrou sans transformer une panne en épidémie.
//!
//! **Le problème que ça règle.** Si un fil panique en tenant un `Mutex`, Rust
//! l'*empoisonne* : tous les `lock()` suivants rendent une erreur, et un
//! `.unwrap()` derrière panique à son tour. Une faute unique, dans un coin,
//! devient donc une panne **permanente et globale** — et globale au sens le plus
//! fort, puisque cinq états sont partagés par toutes les fenêtres : les projets,
//! le registre des fenêtres, l'état des agents, le superviseur, le serveur MCP.
//!
//! Concrètement : une panique dans une conversation d'un projet, et plus aucune
//! conversation d'aucun projet ne repart jusqu'au redémarrage. C'est exactement
//! « un bug d'un côté fait tout planter », et ça n'a rien à voir avec le
//! découpage en processus — ça vit à l'intérieur d'un seul.
//!
//! **Pourquoi passer outre est le bon choix ici.** L'empoisonnement est une
//! alarme, pas une protection : il dit « quelqu'un est mort en tenant ceci, la
//! donnée est peut-être incohérente ». Pour ce qu'on garde — des tables de
//! processus vivants, de sessions, de fenêtres — une incohérence se corrige au
//! prochain écrit, alors qu'un refus est définitif. Aucune de ces structures ne
//! porte d'invariant qu'une lecture partielle rendrait dangereux : ce sont des
//! `HashMap`, et une `HashMap` reste une `HashMap`.
//!
//! Et la panique n'est pas perdue pour autant : `vigil::watch_panics` l'écrit
//! au journal. On garde l'information, on refuse la contagion.

use std::sync::{Mutex, MutexGuard};

/// Le contenu du verrou, empoisonné ou non.
pub fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
