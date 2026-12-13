//! Une horloge monotone commune, en millisecondes depuis le premier appel.
//!
//! `Instant` ne se range pas dans un atomique, et c'est un atomique qu'il faut :
//! le fil de lecture marque l'activité à chaque ligne reçue, sans jamais prendre
//! un verrou que quelqu'un d'autre pourrait tenir.

use std::sync::OnceLock;
use std::time::Instant;

pub fn ticks() -> i64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as i64
}
