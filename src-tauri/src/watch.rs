//! Savoir que l'interface est morte **pendant qu'elle l'est**.
//!
//! `vigil` répond à « la session d'avant est-elle morte ? », au lancement
//! suivant, et c'est déjà beaucoup. Mais il ne dit jamais **de quoi** elle est
//! morte, parce qu'il arrive après.
//!
//! **Le trou qu'on bouche, constaté en vrai.** Quand better-vibes gèle, le
//! journal continue de s'écrire : les fils de fond — lecteurs de `stderr`,
//! services, guetteurs de déploiement — n'ont jamais cessé de tourner. On lit
//! donc un journal parfaitement vivant sur les deux heures pendant lesquelles
//! l'humain regardait une fenêtre morte, et rien dedans ne dit « je suis
//! gelé ». Ce n'est pas l'application qui s'arrête, c'est **un seul fil** : le
//! fil de l'interface. Aucun de ceux qui écrivent au journal n'est celui-là.
//!
//! **La mesure, donc, plutôt que le témoignage.** On ne peut pas demander au
//! fil bloqué de raconter qu'il est bloqué. On lui pose une question triviale
//! chaque seconde, depuis un fil de fond, et on regarde s'il répond. C'est tout
//! le mécanisme, et c'est le seul qui marche : Windows n'en fait pas d'autre
//! pour décider d'afficher « ne répond pas » puis de fermer la fenêtre
//! (`AppHangB1` dans l'observateur d'événements).
//!
//! **Et le nom de ce qui bloque.** Une commande Tauri déclarée sans `async`
//! s'exécute sur le fil de l'interface — c'est le défaut du macro, pas un
//! accident (`ExecutionContext::Blocking`). Il y en a quatre-vingt-quinze chez
//! nous. En les nommant à l'entrée et en les chronométrant à la sortie, le
//! guetteur peut dire non seulement « ça ne répond plus » mais « ça ne répond
//! plus **dans `acp_respond_permission`, depuis douze secondes** ». La
//! différence entre un symptôme et une adresse.
//!
//! Le chronométrage sert aussi quand tout va bien : une commande qui tient le
//! fil trois cents millisecondes ne gèle rien, mais elle est déjà sur la
//! trajectoire. On les nomme avant qu'elles ne coûtent une session.
//!
//! Rien ne part nulle part, même règle que `vigil` : le rapport, c'est le
//! journal, en local.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::AppHandle;

use crate::held::held;

/// Une question par seconde. Assez fin pour dater un gel à la seconde près,
/// assez rare pour ne rien coûter : la réponse est un `store` atomique.
const BEAT: Duration = Duration::from_secs(1);

/// Le seuil au-delà duquel on parle. Cinq secondes, parce que c'est celui de
/// Windows pour griser une fenêtre — en deçà on décrirait une lenteur, pas une
/// panne, et un journal qui crie pour une lenteur ne se lit plus.
const STUCK: Duration = Duration::from_secs(5);

/// Puis on répète, pour que la **durée** du gel se lise dans le journal. Un
/// seul message ne dirait pas si l'interface est revenue au bout de six
/// secondes ou jamais.
const AGAIN: Duration = Duration::from_secs(15);

/// Une commande qui occupe le fil de l'interface plus longtemps que ça est
/// déjà une gêne visible — trois images perdues à soixante hertz.
const SLOW: Duration = Duration::from_millis(300);

/// Combien d'échecs d'affilée avant de renoncer.
///
/// `run_on_main_thread` échoue quand la boucle d'événements est fermée, c'est-à-dire
/// quand l'application s'en va : à ce moment-là le guetteur n'a plus rien à
/// garder. Plusieurs plutôt qu'un seul, parce qu'un échec isolé au démarrage ne
/// doit pas nous priver du guetteur pour toute la session.
const GIVE_UP: u32 = 5;

/// Une commande en cours sur le fil de l'interface.
struct Call {
    name: String,
    since: Instant,
}

/// La pile, et pas une seule case : rien n'interdit qu'une commande en déclenche
/// une autre, et écraser la case rendrait alors le guetteur menteur au pire
/// moment. Une pile ne se trompe pas, et son sommet est la réponse.
///
/// **On la prend en bloquant, et c'est le correctif du 3 septembre.** L'entrée
/// empilait par `try_lock` alors que la sortie dépilait toujours : verrou pris
/// ailleurs au mauvais moment, et la commande n'était jamais empilée pendant
/// que sa sortie retirait celle du voisin. Deux fenêtres qui appellent en même
/// temps suffisaient à désaligner la pile, et le guetteur annonçait alors
/// « aucune commande en cours » pendant qu'une commande tenait le fil. C'est
/// exactement ce qu'on a lu le jour du gel de trois minutes, et c'est ce qui a
/// rendu le journal inutilisable.
///
/// Bloquer ici ne coûte rien et ne risque rien : personne ne garde ce verrou
/// plus longtemps qu'un `push` ou un `pop`. Un fil d'interface bloqué dans une
/// commande ne le tient pas — il l'a rendu à l'entrée.
fn stack() -> &'static Mutex<Vec<Call>> {
    static S: OnceLock<Mutex<Vec<Call>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// La dernière commande **terminée**.
///
/// Parce que le fil de l'interface ne se bloque pas que dans nos commandes : la
/// création d'une fenêtre, une opération de webview, un greffon en tiennent
/// aussi. Quand la pile est vide, savoir ce qui venait de s'exécuter est le
/// seul indice qui reste — et il vaut mieux que rien.
fn last() -> &'static Mutex<Option<(String, Instant)>> {
    static L: OnceLock<Mutex<Option<(String, Instant)>>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// La question posée, et la dernière à laquelle il a été répondu.
static SEQ: AtomicU64 = AtomicU64::new(0);
static ACK: AtomicU64 = AtomicU64::new(0);

/// Le passage d'une commande sur le fil de l'interface, refermé tout seul.
///
/// Un garde plutôt qu'un appel de sortie, parce qu'une commande peut rendre la
/// main par un `?` : la sortie oubliée laisserait un nom sur la pile pour
/// toujours, et le guetteur accuserait ensuite une commande finie depuis une
/// heure.
pub struct Frame(());

impl Drop for Frame {
    fn drop(&mut self) {
        let Some(call) = pop() else { return };
        let took = call.since.elapsed();
        if took >= SLOW {
            log::warn!(
                "[watch] `{}` a tenu le fil de l'interface {} ms",
                call.name,
                took.as_millis()
            );
        }
        *held(last()) = Some((call.name, Instant::now()));
    }
}

/// Nomme la commande qui prend le fil, et rend de quoi la dépiler.
///
/// **Pas seulement des commandes, et c'est le gel du 9 septembre qui l'a
/// imposé.** Vingt et une minutes de fenêtre morte, mémoire à moitié libre, et
/// pour tout diagnostic : « aucune commande en cours ». Vrai, et inutile — le
/// fil était pris ailleurs. Or ce qui tourne sur le fil de l'interface **hors**
/// des commandes est court et connu : les rappels du navigateur — navigation,
/// redimensionnement, onglet demandé par une page. Ils s'annoncent donc ici
/// comme le reste, avec un nom en `module:rappel`. Une adresse plutôt qu'un
/// silence : le module ne sert qu'à ça.
///
/// **Ce qu'on mesure ici est l'occupation du fil de l'interface, pas la durée
/// de la commande** — et c'est voulu. Une commande `async` rend la main dès
/// qu'elle est confiée à l'exécuteur : son passage ici dure quelques
/// microsecondes, et c'est la vérité qu'on cherche. Celles qui pèsent sont
/// exactement celles qui restent.
pub fn enter(name: &str) -> Frame {
    held(stack()).push(Call {
        name: name.to_string(),
        since: Instant::now(),
    });
    Frame(())
}

fn pop() -> Option<Call> {
    held(stack()).pop()
}

/// Le guetteur, sur son propre fil.
///
/// Il se contente de poser la question et d'attendre : tout ce qu'il touche est
/// pris par `try_lock`, jamais par `lock`. Un guetteur qui peut se bloquer sur
/// ce qu'il surveille ne surveille rien — ce serait exactement la panne qu'il
/// est là pour décrire, en pire, puisqu'elle serait muette.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let mut answered = Instant::now();
        let mut said: Option<Instant> = None;
        let mut failures = 0u32;

        loop {
            let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
            // La question la plus bête possible : ranger un nombre. Si le fil
            // de l'interface est vivant, elle lui coûte moins qu'un battement
            // de curseur ; s'il est bloqué, elle attend en file avec le reste.
            match app.run_on_main_thread(move || {
                ACK.fetch_max(seq, Ordering::SeqCst);
            }) {
                Ok(()) => failures = 0,
                Err(_) => {
                    failures += 1;
                    if failures >= GIVE_UP {
                        return;
                    }
                }
            }

            std::thread::sleep(BEAT);

            if ACK.load(Ordering::SeqCst) >= seq {
                if said.take().is_some() {
                    log::warn!(
                        "[watch] l'interface répond de nouveau, après {} s de silence",
                        answered.elapsed().as_secs()
                    );
                }
                answered = Instant::now();
                continue;
            }

            let frozen = answered.elapsed();
            if frozen < STUCK {
                continue;
            }
            // Une fois, puis toutes les `AGAIN` : c'est la répétition qui donne
            // la durée, et l'espacement qui garde le journal lisible.
            if said.is_some_and(|when| when.elapsed() < AGAIN) {
                continue;
            }
            said = Some(Instant::now());
            /* **Le numéro de processus, et il a coûté une enquête.**
             *
             * Deux better-vibes ouverts écrivent dans le même journal, et rien
             * ne disait lequel parlait. Deux gels simultanés s'y lisaient comme
             * un seul, et la seule chose qui a fini par trahir la présence de
             * deux processus était trois cents millisecondes d'écart entre deux
             * durées censées être la même. */
            log::error!("[watch] (pid {}) {}", std::process::id(), diagnose(frozen));
        }
    });
}

/// Ce qu'on peut dire honnêtement du gel en cours.
///
/// Quatre cas, et chacun oriente ailleurs : une commande nommée envoie droit
/// sur une fonction ; une pile vide avec une dernière commande connue dit que
/// le blocage est **entre** nos commandes, du côté fenêtre ou webview ; rien du
/// tout dit que ça n'a jamais commencé, donc le démarrage ; et une pile qu'on
/// n'a pas pu lire ne dit rien du tout — ce qui est encore une réponse, à
/// condition de ne pas la déguiser en « aucune commande ».
fn diagnose(frozen: Duration) -> String {
    let mut out = format!("l'interface ne répond plus depuis {} s", frozen.as_secs());

    /* **La mémoire, avant tout le reste, et c'est du vécu.**
     *
     * Un gel de dix-sept minutes n'a laissé ici que « aucune commande en
     * cours » — vrai, et parfaitement inutile. Windows, lui, savait : « mémoire
     * virtuelle minimale insuffisante », dans son propre journal, à la seconde
     * près. Un fil d'interface qui attend une page ne tient aucune commande, et
     * c'est exactement le cas que la phrase d'en dessous décrit le plus mal.
     *
     * Le chiffre passe donc devant : quand la charge validée est au plancher,
     * on a la cause, et ce qui suit n'est plus qu'un détail. */
    out.push_str(&crate::mem::describe());

    let running = stack()
        .try_lock()
        .ok()
        .map(|s| s.last().map(|c| (c.name.clone(), c.since.elapsed())));

    match running {
        Some(Some((name, since))) => out.push_str(&format!(
            " — bloquée dans `{name}`, entrée il y a {} s",
            since.as_secs()
        )),
        // Le verrou refusé n'est pas une pile vide, et les confondre est
        // précisément le mensonge qu'on vient de corriger : on dit qu'on n'a
        // pas pu lire plutôt que d'affirmer qu'il n'y avait rien.
        None => out.push_str(" — pile des commandes illisible (verrou pris)"),
        Some(None) => {
            let previous = last()
                .try_lock()
                .ok()
                .and_then(|l| l.as_ref().map(|(n, t)| (n.clone(), t.elapsed())));
            match previous {
                Some((name, ago)) => out.push_str(&format!(
                    " — aucune commande en cours ; la dernière était `{name}`, finie il y a {} s",
                    ago.as_secs()
                )),
                None => out.push_str(" — aucune commande n'a encore tourné"),
            }
        }
    }
    out
}
