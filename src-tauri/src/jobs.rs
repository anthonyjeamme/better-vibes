//! No process outlives the application.
//!
//! Charter, invariant 6. Killing cleanly on shutdown isn't enough: if the
//! application dies abruptly — a rebuild in development, a crash, the task
//! manager — the shutdown code never runs and the children are orphaned. We
//! counted nine in one afternoon, with ports squatted by servers nobody
//! claimed any more.
//!
//! The only thing that survives a hard kill is a **Job Object**: the operating
//! system itself kills the attached processes when the job's last handle
//! closes — that is, when our process disappears, however it does.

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

    /// The job lives as long as the process: we never close its handle on
    /// purpose.
    struct Job(HANDLE);

    // The handle is used read-only by the Win32 API.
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
                log::warn!("[jobs] job limit refused: {ok:?}");
                return None;
            }
            Some(Job(handle))
        })
        .as_ref()
        .map(|j| j.0)
    }

    /// Attaches a process to the application's job.
    pub fn adopt(child: &Child) {
        use std::os::windows::io::AsRawHandle;

        let Some(job) = job() else { return };
        let handle = HANDLE(child.as_raw_handle() as _);
        unsafe {
            if let Err(e) = AssignProcessToJobObject(job, handle) {
                // Not fatal: explicit cleanup stays as the safety net.
                log::warn!("[jobs] rattachement impossible (pid {}) : {e}", child.id());
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::process::Child;

    /// On other systems, explicit cleanup is still the only way for now.
    pub fn adopt(_child: &Child) {}
}

pub use imp::adopt;
