//! Aucun processus ne survit à l'application.
//!
//! Charte, invariant 6. Tuer proprement à la fermeture ne suffit pas : si
//! l'application meurt brutalement — recompilation en développement, plantage,
//! gestionnaire des tâches — le code d'arrêt ne s'exécute jamais et les enfants
//! deviennent orphelins. On en a compté neuf en une après-midi, avec des ports
//! squattés par des serveurs que plus personne ne revendiquait.
//!
//! La seule chose qui résiste à un kill brutal est un **Job Object** : le
//! système d'exploitation tue lui-même les processus rattachés quand le dernier
//! descripteur du job se ferme — c'est-à-dire quand notre processus disparaît,
//! quelle qu'en soit la manière.

#[cfg(windows)]
mod imp {
    use std::process::Child;
    use std::sync::OnceLock;

    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// Le job vit aussi longtemps que le processus : on ne ferme jamais son
    /// descripteur volontairement.
    struct Job(HANDLE);

    // Le descripteur est utilisé en lecture seule par l'API Win32.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    static JOB: OnceLock<Option<Job>> = OnceLock::new();

    fn job() -> Option<HANDLE> {
        JOB.get_or_init(|| unsafe {
            let handle = CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?;

            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok.is_err() {
                log::warn!("[jobs] limite du job refusée : {ok:?}");
                return None;
            }
            Some(Job(handle))
        })
        .as_ref()
        .map(|j| j.0)
    }

    /// Rattache un processus au job de l'application.
    pub fn adopt(child: &Child) {
        use std::os::windows::io::AsRawHandle;

        let Some(job) = job() else { return };
        let handle = HANDLE(child.as_raw_handle() as _);
        unsafe {
            if let Err(e) = AssignProcessToJobObject(job, handle) {
                // Pas bloquant : on garde le nettoyage explicite comme filet.
                log::warn!("[jobs] rattachement impossible (pid {}) : {e}", child.id());
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::process::Child;

    /// Sur les autres systèmes, le nettoyage explicite reste la seule voie
    /// pour l'instant.
    pub fn adopt(_child: &Child) {}
}

pub use imp::adopt;
