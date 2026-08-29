//! Ce que la machine peut encore promettre.
//!
//! **Pourquoi ce fichier existe.** Le 28 août, deux better-vibes ouverts se
//! sont figés en même temps, dix-sept minutes, et le journal n'a su dire que
//! « l'interface ne répond plus — aucune commande en cours ». Il a fallu aller
//! chercher l'observateur d'événements de Windows pour lire la seule ligne qui
//! expliquait tout : « mémoire virtuelle minimale insuffisante », à la seconde
//! près. Trente agents Node vivants à neuf cents mégaoctets pièce avaient
//! épuisé la charge validée ; le fil de l'interface attendait une page qui ne
//! venait pas, pendant que les fils de fond, déjà en mémoire, continuaient
//! tranquillement d'écrire au journal.
//!
//! **Ce qu'on mesure, et pas autre chose.** La *charge validée* (« commit
//! charge »), pas la mémoire libre. C'est elle qui a une limite dure — RAM plus
//! fichier d'échange — et c'est elle qui, une fois atteinte, fait échouer ou
//! attendre toute allocation de tout le monde. La mémoire libre, elle, est
//! censée être basse : un système qui n'utilise pas sa RAM la gaspille.
//!
//! Windows seulement, et sans regret : c'est là que ça s'est produit, et
//! ailleurs le chiffre n'a pas la même signification. Les appelants traitent
//! `None` comme « on ne sait pas » et ne changent alors rien à leur conduite —
//! une décision prise sur un chiffre inventé serait pire que pas de décision.

/// Un mébioctet.
const MB: u64 = 1024 * 1024;

/// La charge validée : `(disponible, limite)`, en mébioctets.
///
/// `None` quand on ne sait pas — hors Windows, ou si l'appel échoue.
#[cfg(windows)]
pub fn commit() -> Option<(u64, u64)> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut status) }.ok()?;
    Some((status.ullAvailPageFile / MB, status.ullTotalPageFile / MB))
}

#[cfg(not(windows))]
pub fn commit() -> Option<(u64, u64)> {
    None
}

/// La même chose, prête à mettre dans une phrase. Vide si on ne sait pas :
/// mieux vaut une ligne de journal plus courte qu'une ligne qui affirme.
pub fn describe() -> String {
    match commit() {
        Some((avail, total)) => format!(
            " — charge validée : {avail} Mio disponibles sur {total} ({}%)",
            if total == 0 { 0 } else { avail * 100 / total }
        ),
        None => String::new(),
    }
}

/// La machine est-elle à l'étroit ?
///
/// Le seuil est en valeur absolue, pas en pourcentage, et c'est voulu : ce qui
/// compte est « reste-t-il de quoi ouvrir ce que je m'apprête à ouvrir », et un
/// agent coûte à peu près un gigaoctet. Quatre, c'est de quoi en lancer un sans
/// que le suivant soit une roulette.
///
/// `false` quand on ne sait pas : on ne serre pas la vis sur une supposition.
pub fn tight() -> bool {
    commit().is_some_and(|(avail, _)| avail < 4096)
}

#[cfg(test)]
mod tests {
    /// Le chiffre doit exister et être sensé : c'est un appel système, et un
    /// appel système mal formé rend zéro sans se plaindre — `dwLength` oublié,
    /// et `GlobalMemoryStatusEx` refuse tout net.
    #[cfg(windows)]
    #[test]
    fn la_charge_validee_se_lit() {
        let (avail, total) = super::commit().expect("Windows sait toujours répondre");
        assert!(total > 0, "une limite de charge validée nulle n'existe pas");
        assert!(avail <= total, "{avail} disponibles sur {total} n'a pas de sens");
    }
}
