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
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}
