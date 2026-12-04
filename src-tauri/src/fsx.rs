//! Écriture atomique : le fichier est complet, ou il est l'ancien.
//!
//! `fs::write` tronque puis remplit : un crash entre les deux laisse un fichier
//! à moitié écrit, que nos parseurs tolérants prennent pour un fichier vide —
//! la tâche disparaît du tableau, le registre repart de zéro. Écrire à côté
//! puis renommer déplace le risque sur un fichier temporaire que personne ne
//! lit : la cible, elle, passe d'une version complète à l'autre.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Distingue deux écritures simultanées du même fichier : chacune son
/// temporaire, et le `rename` de chacune reste entier. Le perdant écrase le
/// gagnant — c'était déjà le contrat — mais aucun des deux ne mélange.
static SEQ: AtomicU64 = AtomicU64::new(0);

pub fn write_atomic(path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let path = path.as_ref();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    // Dans le même dossier, donc sur le même volume : c'est la condition pour
    // que `rename` soit un remplacement et pas une copie.
    let tmp = path.with_file_name(format!(
        ".{name}.{}-{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&tmp, contents)?;
    // `rename` remplace une cible existante, sur Windows aussi
    // (`MOVEFILE_REPLACE_EXISTING`).
    match retrying(|| std::fs::rename(&tmp, path)) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Lit un fichier texte ; `Ok(None)` s'il n'existe pas.
///
/// **« Absent » et « illisible » ne sont pas la même réponse.** Lire le
/// fichier des sessions en confondant les deux faisait d'un accès refusé un
/// fil sans session : on en ouvrait une neuve, et la vraie était perdue.
pub fn read_text(path: impl AsRef<Path>) -> std::io::Result<Option<String>> {
    match retrying(|| std::fs::read_to_string(path.as_ref())) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// **Sous Windows, un fichier qu'on remplace se refuse un instant.**
///
/// L'antivirus ou l'indexeur qui l'ouvre juste après une écriture, ou un
/// `rename` voisin en cours, rendent « accès refusé » ou « fichier utilisé »
/// pendant quelques millisecondes. Ce n'était pas réessayé, et l'erreur était
/// avalée : le pointeur de session d'un fil n'était pas écrit, ou pas lu, et
/// le fil rouvrait sur une session neuve et vide — vu le 4 décembre sur huit
/// fils d'un coup. Quelques essais rapprochés suffisent ; « absent » n'est
/// jamais réessayé, c'est une vraie réponse.
fn retrying<T>(mut op: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    const TRIES: u32 = 8;
    let mut n = 0;
    loop {
        match op() {
            Ok(v) => return Ok(v),
            Err(e) if n + 1 < TRIES && transient(&e) => {
                n += 1;
                std::thread::sleep(std::time::Duration::from_millis(15 * u64::from(n)));
            }
            Err(e) => return Err(e),
        }
    }
}

fn transient(e: &std::io::Error) -> bool {
    use std::io::ErrorKind::*;
    // 32 : ERROR_SHARING_VIOLATION, 33 : ERROR_LOCK_VIOLATION.
    matches!(e.kind(), PermissionDenied | Interrupted | WouldBlock)
        || matches!(e.raw_os_error(), Some(32) | Some(33))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_n_est_pas_illisible() {
        let dir = std::env::temp_dir().join(format!("fsx-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let f = dir.join("absent.json");
        let _ = std::fs::remove_file(&f);
        assert!(matches!(read_text(&f), Ok(None)));
        write_atomic(&f, "{}").unwrap();
        assert_eq!(read_text(&f).unwrap().as_deref(), Some("{}"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn un_refus_passager_est_reessaye() {
        let mut calls = 0;
        let r = retrying(|| {
            calls += 1;
            if calls < 3 {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            } else {
                Ok(calls)
            }
        });
        assert_eq!(r.unwrap(), 3);
    }

    #[test]
    fn absent_n_est_pas_reessaye() {
        let mut calls = 0;
        let r: std::io::Result<()> = retrying(|| {
            calls += 1;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        });
        assert!(r.is_err());
        assert_eq!(calls, 1);
    }
}
