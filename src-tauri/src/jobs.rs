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
//!
//! **Unix has no Job Object, and that cost 28 GB.** Measured on a colleague's
//! mac: `better-vibes` at 28.67 GB in the Force Quit panel, some forty orphaned
//! `claude` processes. `adopt` did nothing there, and `kill_tree` fell back on
//! `child.kill()` — which kills the Node adapter and leaves the engine that
//! adapter had started. Every recycled agent left one behind, and the sweep
//! recycles after twenty minutes of silence: doing nothing was enough to pile
//! them up.
//!
//! Hence two layers, which cover different failures:
//!   - **`isolate`**, before the spawn: the child leads its own process group,
//!     and `kill_tree` kills the group. This is what every normal path uses —
//!     closing a conversation, recycling, quitting;
//!   - **`reap`**, at startup: what the previous session left behind when it was
//!     killed without the chance to run any of that.

#[cfg(windows)]
mod imp {
    use std::process::{Child, Command};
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

    /// Nothing to prepare: `taskkill /T` walks the tree by parent, and the job
    /// catches whatever escapes it.
    pub fn isolate(_cmd: &mut Command) {}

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

    /// The job did it before we ran a single line.
    pub fn reap() {}

    /// Nothing was written down, so there is nothing to tear up.
    pub fn disarm() {}
}

#[cfg(not(windows))]
mod imp {
    use std::io::Write;
    use std::path::PathBuf;
    use std::process::{Child, Command, Stdio};

    use super::decide::{reapable, Proc};

    /// One ledger per process, named after our pid, in the system's temp folder.
    ///
    /// Per process for the reason `vigil` keeps one mark per process: two
    /// windows, or a development build alongside an installed one, and a single
    /// shared file would have each session claiming the other's children.
    ///
    /// In the temp folder rather than the app's config: this is neither state of
    /// the app nor state of the work, it is a note left for the next boot. It is
    /// also the only place we can write without an `AppHandle`, and `adopt` is
    /// called from the spawn sites, which have none.
    fn ledger() -> PathBuf {
        std::env::temp_dir().join(format!("better-vibes-kids-{}.pids", std::process::id()))
    }

    fn silent(cmd: &mut Command) -> &mut Command {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
    }

    /// The child leads its own process group, so that killing the group kills
    /// everything it started — the engine behind the adapter, vite behind
    /// `pnpm dev`.
    ///
    /// `0` means "your own pid as the group id", and that is what makes the
    /// group nameable afterwards: it is the child's pid, which we already hold.
    pub fn isolate(cmd: &mut Command) {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    /// Writes the child down, for the boot that follows a hard kill.
    ///
    /// Appended, then forgotten: this session never reads it back, it is the
    /// next one's business. A failure here is logged and nothing more — losing
    /// the safety net must not cost the launch it was protecting.
    pub fn adopt(child: &Child) {
        let path = ledger();
        let wrote = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut f| writeln!(f, "{}", child.id()));
        if let Err(e) = wrote {
            log::warn!("[jobs] registre inutilisable ({}) : {e}", path.display());
        }
    }

    /// Removes our ledger: this session is leaving properly, and `kill_tree` has
    /// already dealt with everything in it.
    ///
    /// Left behind, it would be read by the next boot as a list of orphans —
    /// numbers that are dead, or worse, handed to someone else since.
    pub fn disarm() {
        let _ = std::fs::remove_file(ledger());
    }

    /// Kills a whole process group. A negative pid names the group, and that is
    /// the entire point of `isolate`.
    ///
    /// **Only ever call this on a group you know still exists.** A pid whose
    /// process has been reaped is a free number, and the system hands those out
    /// again; a group id read from a corpse can name a stranger tomorrow.
    /// `kill_tree` checks the child is alive, `reap` reads the process table.
    pub fn kill_group(pgid: u32) {
        let _ = silent(&mut Command::new("kill"))
            .args(["-KILL", &format!("-{pgid}")])
            .status();
    }

    /// The process table, once.
    ///
    /// `ps -A` rather than `ps -g <group>`, which would be the direct question:
    /// BSD reads `-g` as a process group and Linux as a group *name*, and the
    /// same line would then mean two things. Reading everything and filtering
    /// ourselves has one meaning everywhere.
    fn table() -> Vec<Proc> {
        let out = silent(&mut Command::new("ps"))
            .args(["-A", "-o", "pid=,pgid=,ppid=,comm="])
            .output();
        let Ok(out) = out else { return Vec::new() };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| {
                let mut f = line.split_whitespace();
                let pid = f.next()?.parse().ok()?;
                let pgid = f.next()?.parse().ok()?;
                let ppid = f.next()?.parse().ok()?;
                // `comm` comes back as a path when the binary was launched by
                // path — `node` arrives as `/opt/homebrew/bin/node`. The bare
                // name is what we compare.
                let comm = f.next()?.rsplit('/').next().unwrap_or_default().to_string();
                Some(Proc { pid, pgid, ppid, comm })
            })
            .collect()
    }

    /// Orphans: the previous session's, and our own.
    ///
    /// **Our own, because a leader can die before its children.** `kill_tree`
    /// only kills the group of a child that is still alive — after the adapter
    /// has crashed on its own, its pid is a free number and signalling it would
    /// be a shot in the dark. So that engine stays, and nothing but a pass like
    /// this one comes back for it. Called at startup and from the agent sweep.
    ///
    /// **The known hole is pid reuse**, and it is why this function is more
    /// suspicious than it looks. A group id read from a file may have been
    /// handed to someone else since, and here a mistake does not stay silent —
    /// it kills. So a group is only signalled when all of this holds:
    ///
    ///   - the session that wrote it is gone, or it is ours;
    ///   - the group still has members — an empty one has nothing to kill and
    ///     everything to get wrong;
    ///   - every member runs one of `OURS`;
    ///   - no member is still answering to a parent outside the group, which is
    ///     what "orphaned" means here — and what tells our leftovers apart both
    ///     from a stranger's tree and from our own children, which answer to us.
    ///
    /// Each of those alone would let something through. What survives all four
    /// is ours with enough certainty to send a signal.
    pub fn reap() {
        let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
            return;
        };
        let me = std::process::id();
        let table = table();
        let files: Vec<(PathBuf, u32)> = entries
            .flatten()
            .filter_map(|e| {
                let owner = e
                    .file_name()
                    .to_str()?
                    .strip_prefix("better-vibes-kids-")?
                    .strip_suffix(".pids")?
                    .parse::<u32>()
                    .ok()?;
                // Our own number on someone else's ledger: the system handed it
                // back, and the session that held it never went through the
                // exit. Its children are not ours, but they are nobody's.
                (owner == me || !table.iter().any(|p| p.pid == owner))
                    .then(|| (e.path(), owner))
            })
            .collect();

        for (path, owner) in files {
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            for pgid in text.lines().filter_map(|l| l.trim().parse::<u32>().ok()) {
                if !reapable(&table, pgid) {
                    continue;
                }
                log::warn!("[jobs] groupe {pgid} orphelin, tué.");
                kill_group(pgid);
            }
            // Ours stays: it is still being written to, and `disarm` tears it up
            // when we leave. Anyone else's has been read for the last time.
            if owner != me {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// Ce qui décide, séparé de ce qui tue.
///
/// `reap` ne peut pas se vérifier : elle lit une table de processus et envoie
/// des signaux. Le jugement, lui, est une fonction de données — on lui donne
/// une table et un numéro de groupe, elle rend oui ou non. C'est la même
/// séparation que `choose` et `reclaim` dans `agent`, et pour la même raison :
/// c'est la seule partie où une erreur se raconte, et la seule qu'un test peut
/// tenir.
///
/// Compilé partout sous test, nulle part ailleurs sous Windows : le Job Object
/// n'a besoin de personne pour juger.
#[cfg(any(not(windows), test))]
mod decide {
    /// The names we launch, and what they launch. See `reapable`: this list is
    /// one of the things standing between a recycled pid and a stranger's
    /// process group that we would kill by mistake.
    ///
    /// `node` is the Claude bridge (`sidecar/claude.mjs`), `claude` the engine it starts, `sh`
    /// a service's command (`services.rs`) — and under that one, whatever the
    /// project declares. Which is why a group we cannot name entirely is
    /// refused: an unknown member means we are not looking at one of ours.
    const OURS: [&str; 3] = ["node", "claude", "sh"];

    /// One line of `ps`: who, under whom, in which group, running what.
    pub struct Proc {
        pub pid: u32,
        pub pgid: u32,
        pub ppid: u32,
        pub comm: String,
    }

/// The three checks that need the process table.
pub fn reapable(table: &[Proc], pgid: u32) -> bool {
    let group: Vec<&Proc> = table.iter().filter(|p| p.pgid == pgid).collect();
    !group.is_empty()
        && group.iter().all(|p| OURS.contains(&p.comm.as_str()))
        && group
            .iter()
            .all(|p| p.ppid <= 1 || group.iter().any(|q| q.pid == p.ppid))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, pgid: u32, ppid: u32, comm: &str) -> Proc {
        Proc { pid, pgid, ppid, comm: comm.to_string() }
    }

    /// The case that cost 28 GB, seen from the next boot: the adapter is
    /// gone, the engine it started is still there, reparented to `1`.
    #[test]
    fn un_moteur_orphelin_se_ramasse() {
        let table = vec![p(4200, 4200, 1, "claude")];
        assert!(reapable(&table, 4200));
    }

    /// A whole service tree, hard-killed with the application.
    #[test]
    fn un_arbre_de_service_entier_se_ramasse() {
        let table = vec![p(90, 90, 1, "sh"), p(91, 90, 90, "node")];
        assert!(reapable(&table, 90));
    }

    /// **The reason this function exists.** The number was handed out again,
    /// and what carries it now is not ours. Nothing must happen.
    #[test]
    fn un_numero_recycle_ne_tue_personne() {
        let table = vec![p(4200, 4200, 1, "Safari")];
        assert!(!reapable(&table, 4200));
    }

    /// One stranger in the group is enough: we are not looking at ours.
    #[test]
    fn un_inconnu_dans_le_groupe_arrete_tout() {
        let table = vec![p(90, 90, 1, "sh"), p(91, 90, 90, "Xcode")];
        assert!(!reapable(&table, 90));
    }

    /// Someone else is watching this tree: its leader still answers to a
    /// parent that isn't in the group and isn't `init`.
    #[test]
    fn un_arbre_encore_surveille_reste() {
        let table = vec![p(90, 90, 77, "sh"), p(91, 90, 90, "node")];
        assert!(!reapable(&table, 90));
    }

    /// A group nobody is in: there is nothing to kill, and every reason to
    /// get it wrong.
    #[test]
    fn un_groupe_vide_ne_se_ramasse_pas() {
        assert!(!reapable(&[], 4200));
    }
}
}

pub use imp::adopt;
pub use imp::disarm;
pub use imp::isolate;
pub use imp::reap;

#[cfg(not(windows))]
pub use imp::kill_group;
