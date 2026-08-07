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
//! **La marque, pas le rapport.** Un fichier minuscule par processus, posé au
//! démarrage, effacé à l'arrêt propre. S'il est encore là au lancement suivant
//! et que son processus ne répond plus, la session d'avant est morte sans passer
//! par la sortie. C'est tout ce qu'on peut savoir honnêtement, et c'est déjà la
//! seule chose qui manquait : la différence entre « je ne sais pas » et « ça a
//! été tué ».
//!
//! **Par processus**, parce qu'une seule pour toute la machine mentait dès la
//! deuxième fenêtre — voir `PREFIX` plus bas, qui raconte comment.
//!
//! Rien ne part nulle part. Pas de télémétrie, pas de fenêtre « envoyer un
//! rapport » : le rapport, c'est le journal, en local, que l'humain relit ou
//! colle à un agent.

use std::path::PathBuf;

use tauri::{AppHandle, Manager};

/// **Une marque par processus.** C'est tout le correctif, et il a une histoire.
///
/// Il n'y en avait qu'une, pour toute l'application. Or on ouvre plusieurs
/// projets, donc plusieurs fenêtres, et elles s'écrasaient : la dernière
/// démarrée effaçait l'heure de la précédente. Le détecteur devenait alors faux
/// **dans les deux sens** — A meurt salement, B sort proprement et retire la
/// marque, le plantage de A disparaît ; ou A tourne encore, et son heure fait
/// déclarer « mal arrêtée » une session qui allait très bien.
///
/// Constaté en s'en servant, sur un vrai gel : le message accusait une session
/// ouverte vingt secondes plus tôt, sans qu'on puisse dire si c'était la bonne.
/// Un détecteur dont on doit se méfier ne sert à rien — c'est précisément la
/// différence entre « je ne sais pas » et « ça a été tué » qu'il devait rendre.
const PREFIX: &str = "running-";
const SUFFIX: &str = ".mark";
/// L'ancienne marque unique. Lue une dernière fois, puis retirée : sans ça elle
/// resterait là pour toujours, à accuser une session de 2026 à chaque lancement.
const LEGACY: &str = "running.mark";

fn dir(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn mark_path(app: &AppHandle) -> Option<PathBuf> {
    Some(dir(app)?.join(format!("{PREFIX}{}{SUFFIX}", std::process::id())))
}

/// Le processus tourne-t-il encore ?
///
/// **Le réemploi d'identifiant est le trou connu**, et on le laisse ouvert
/// sciemment : Windows peut redonner le numéro d'un processus mort à un autre,
/// et on conclurait alors « encore en vie » sur une session qui a bel et bien
/// planté. C'est un silence, jamais une fausse accusation — le sens dans lequel
/// on préfère se tromper. Le fermer demanderait de comparer l'heure de
/// démarrage du processus, donc d'écrire ici ce que le système sait déjà.
#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // `STILL_ACTIVE` en clair : la constante du crate est typée pour les codes
    // d'erreur, pas pour un code de sortie, et la convertir coûterait plus de
    // lignes que la valeur n'en vaut.
    const STILL_ACTIVE: u32 = 259;

    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0u32;
        let read = GetExitCodeProcess(handle, &mut code).is_ok();
        let _ = CloseHandle(handle);
        read && code == STILL_ACTIVE
    }
}

/// Ailleurs, le signal nul : il ne tue rien, il demande seulement si quelqu'un
/// répond. Par la commande plutôt que par `libc`, qui n'est pas une dépendance
/// d'ici et ne le deviendrait que pour cette ligne.
#[cfg(not(windows))]
fn alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Pose la marque de ce processus, et rend les sessions mortes sans un mot.
///
/// L'ordre compte : on **lit avant d'écrire**, sinon on efface la preuve qu'on
/// cherchait. Et on écrit l'heure plutôt qu'un octet vide — savoir quand la
/// session morte avait démarré situe l'incident dans le journal.
///
/// Plusieurs, au pluriel : deux fenêtres peuvent être tombées ensemble, et n'en
/// annoncer qu'une laisserait croire que l'autre va bien.
pub fn arm(app: &AppHandle) -> Vec<String> {
    let Some(dir) = dir(app) else {
        return Vec::new();
    };
    let mut dead = Vec::new();

    let legacy = dir.join(LEGACY);
    if let Ok(when) = std::fs::read_to_string(&legacy) {
        dead.push(format!("démarrée à {}", when.trim()));
        let _ = std::fs::remove_file(&legacy);
    }

    let me = std::process::id();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(pid) = name
                .strip_prefix(PREFIX)
                .and_then(|rest| rest.strip_suffix(SUFFIX))
                .and_then(|pid| pid.parse::<u32>().ok())
            else {
                continue;
            };
            // Notre propre numéro, déjà marqué : le système l'a réattribué, et
            // le porteur d'avant n'est jamais passé par la sortie.
            if pid != me && alive(pid) {
                continue;
            }
            let when = std::fs::read_to_string(entry.path()).unwrap_or_default();
            dead.push(format!("pid {pid}, démarrée à {}", when.trim()));
            let _ = std::fs::remove_file(entry.path());
        }
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Some(path) = mark_path(app) {
        let _ = std::fs::write(path, now.to_string());
    }

    dead
}

/// Retire **notre** marque : cette session-ci s'est arrêtée comme il faut.
///
/// La nôtre et pas les autres, ce qui va de soi maintenant qu'elles sont
/// nommées — et qui était tout le défaut quand elles ne l'étaient pas.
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
