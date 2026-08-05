//! Savoir qu'on est mort de l'extérieur.
//!
//! Une application qui plante n'écrit rien : c'est la définition. Ni panique, ni
//! trace, ni code de sortie — le journal s'arrête au milieu d'une phrase, et
//! trois jours plus tard personne ne peut dire si elle a été tuée, si la mémoire
//! a manqué, ou si quelqu'un a fermé la fenêtre.
//!
//! On a vécu le cas : quatre fenêtres disparues d'un coup pendant un
//! `npm install`, et le journal s'arrête net sans un mot. Le Job Object rend la
//! chose totale par construction — quand le processus tombe, le système tue
//! tous les agents de tous les projets — donc l'expérience est « tout a
//! disparu » et il ne reste rien à lire.
//!
//! **La marque, pas le rapport.** Un fichier d'un octet, posé au démarrage,
//! effacé à l'arrêt propre. S'il est encore là au lancement suivant, la session
//! d'avant est morte sans passer par la sortie. C'est tout ce qu'on peut savoir
//! honnêtement, et c'est déjà la seule chose qui manquait : la différence entre
//! « je ne sais pas » et « ça a été tué ».
//!
//! Rien ne part nulle part. Pas de télémétrie, pas de fenêtre « envoyer un
//! rapport » : le rapport, c'est le journal, en local, que l'humain relit ou
//! colle à un agent.

use std::path::PathBuf;

use tauri::{AppHandle, Manager};

const MARK: &str = "running.mark";

fn mark_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join(MARK))
}

/// Pose la marque, et dit si la session précédente s'est mal terminée.
///
/// L'ordre compte : on **lit avant d'écrire**, sinon on efface la seule preuve
/// qu'on cherchait. Et on écrit l'heure plutôt qu'un octet vide — savoir quand
/// la session morte avait démarré situe l'incident dans le journal.
pub fn arm(app: &AppHandle) -> Option<String> {
    let path = mark_path(app)?;
    let previous = std::fs::read_to_string(&path).ok();

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = std::fs::write(&path, now.to_string());

    previous
}

/// Retire la marque : cette session-ci s'est arrêtée comme il faut.
///
/// Appelé sur `RunEvent::Exit`, au même endroit que l'arrêt des services et des
/// agents — les trois disent la même chose, « on part proprement », et se
/// perdraient de vue s'ils vivaient à des endroits différents.
pub fn disarm(app: &AppHandle) {
    if let Some(path) = mark_path(app) {
        let _ = std::fs::remove_file(path);
    }
}

/// Une panique qui laisse une trace.
///
/// Par défaut elle part sur `stderr`, que personne ne lit dans une application
/// installée — la fenêtre disparaît ou se fige, et le journal n'en dit rien.
/// Or une panique est exactement ce qu'on veut lire : elle nomme le fichier et
/// la ligne.
///
/// On **complète** le comportement d'origine plutôt que de le remplacer : en
/// développement, la console reste la façon la plus rapide de voir la trace, et
/// la remplacer par une ligne de journal serait un pas en arrière.
pub fn watch_panics() {
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("[vigil] panique : {info}");
        before(info);
    }));
}
