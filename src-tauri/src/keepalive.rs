//! Le service revient seul : une tâche planifiée Windows le relance s'il manque.
//!
//! L'inscription au démarrage de la session (`service_set_background`) couvre
//! un PC qui s'allume. Elle ne couvre pas un service qui tombe à trois heures
//! du matin, ni une mise à jour dont la relance rate : plus rien ne tourne, et
//! personne ne regarde. La tâche passe toutes les cinq minutes et lance
//! `better-vibes --service`, qui s'en va aussitôt si un service répond déjà
//! (`link::already_serving`).
//!
//! **Sans droits d'administrateur** : un déclencheur « à l'ouverture de
//! session » en demande, un déclencheur horaire non. D'où les deux mécanismes.
//!
//! Seulement pour la version installée. En développement et en essai,
//! l'exécutable inscrit n'existerait plus demain.

use tauri::AppHandle;

/// La cadence, et le premier passage après un démarrage normal.
#[cfg(windows)]
const EVERY_MIN: i64 = 5;
/// Le temps qu'une mise à jour remplace l'exécutable sans qu'on l'ouvre.
#[cfg(windows)]
const UPDATE_MIN: i64 = 10;

#[cfg(windows)]
const TASK: &str = "Better Vibes";

fn wanted(app: &AppHandle) -> bool {
    cfg!(all(windows, not(debug_assertions)))
        && !crate::service::is_trial(app)
        && crate::service::background(app)
}

/// Le service vient de démarrer, ou on vient de demander qu'il reste.
pub fn arm(app: &AppHandle) {
    if wanted(app) {
        #[cfg(windows)]
        register_soon(EVERY_MIN);
    }
}

/// Une mise à jour va s'installer. Repoussée, pas supprimée : si la relance de
/// l'installeur échoue, c'est cette tâche qui remettra le poste debout.
pub fn postpone(app: &AppHandle) {
    if wanted(app) {
        #[cfg(windows)]
        if let Err(e) = register(TASK, UPDATE_MIN) {
            log::error!("[relance] {e}");
        }
    }
}

/// « Quitter », ou l'arrière-plan décoché : plus personne ne le relance.
pub fn disarm(app: &AppHandle) {
    if cfg!(debug_assertions) || crate::service::is_trial(app) {
        return;
    }
    #[cfg(windows)]
    let _ = schtasks(&["/Delete", "/F", "/TN", TASK]);
}

/// Juste avant d'installer une mise à jour depuis le service lui-même.
#[tauri::command(async)]
pub fn service_before_update(app: AppHandle) {
    postpone(&app);
}

#[cfg(windows)]
fn register_soon(minutes: i64) {
    std::thread::spawn(move || {
        if let Err(e) = register(TASK, minutes) {
            log::error!("[relance] {e}");
        }
    });
}

#[cfg(windows)]
fn register(name: &str, minutes: i64) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let user = format!(
        "{}\\{}",
        std::env::var("USERDOMAIN").unwrap_or_default(),
        std::env::var("USERNAME").unwrap_or_default()
    );
    let start = chrono::Local::now() + chrono::Duration::minutes(minutes);
    let text = xml(
        &exe.to_string_lossy(),
        "--service",
        &user,
        &start.format("%Y-%m-%dT%H:%M:%S").to_string(),
    );
    // `schtasks` lit de l'UTF-16 avec sa marque ; en UTF-8, un nom de dossier
    // accentué passe ou non selon la machine.
    let mut bytes = vec![0xFF, 0xFE];
    bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
    let file = std::env::temp_dir().join(format!("better-vibes-task-{}.xml", std::process::id()));
    std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
    let done = schtasks(&["/Create", "/F", "/TN", name, "/XML", &file.to_string_lossy()]);
    let _ = std::fs::remove_file(&file);
    done
}

#[cfg(windows)]
fn schtasks(args: &[&str]) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("schtasks.exe")
        .args(args)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| format!("schtasks : {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(format!(
        "schtasks {} : {}",
        args.first().unwrap_or(&""),
        String::from_utf8_lossy(&out.stderr).trim()
    ))
}

#[cfg(any(windows, test))]
fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// `PT0S` : sans limite de durée — par défaut Windows tue une tâche au bout de
/// trois jours, et le service EST la tâche. Priorité 5 : la normale ; par
/// défaut les agents hériteraient d'une priorité basse.
#[cfg(any(windows, test))]
fn xml(exe: &str, args: &str, user: &str, start: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Relance Better Vibes s'il s'est arrêté.</Description></RegistrationInfo>
  <Triggers><TimeTrigger>
    <Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
    <StartBoundary>{start}</StartBoundary><Enabled>true</Enabled>
  </TimeTrigger></Triggers>
  <Principals><Principal id="Author">
    <UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>{args}</Arguments></Exec></Actions>
</Task>"#,
        exe = escape(exe),
        args = escape(args),
        user = escape(user),
    )
}

/// **La session s'est ouverte seule : on verrouille l'écran.** Après une
/// coupure de courant, Windows ouvre la session pour que le service reparte ;
/// l'écran, lui, n'a pas à rester ouvert à qui passe. Trois conditions : la
/// connexion automatique est réglée, le PC vient de s'allumer, et personne
/// n'a lancé l'application à la main.
pub fn lock_after_boot() {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const JUST_BOOTED_MS: u64 = 5 * 60_000;
        let by_hand = std::env::args().any(|a| a == "--for-client");
        let up = unsafe { windows::Win32::System::SystemInformation::GetTickCount64() };
        if by_hand || up > JUST_BOOTED_MS {
            return;
        }
        let auto = std::process::Command::new("reg.exe")
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon",
                "/v",
                "AutoAdminLogon",
            ])
            .creation_flags(0x0800_0000)
            .output()
            .is_ok_and(|o| auto_logon(&String::from_utf8_lossy(&o.stdout)));
        if auto {
            let _ = std::process::Command::new("rundll32.exe")
                .arg("user32.dll,LockWorkStation")
                .spawn();
        }
    }
}

#[cfg(any(windows, test))]
fn auto_logon(reg: &str) -> bool {
    reg.lines()
        .any(|l| l.trim().starts_with("AutoAdminLogon") && l.split_whitespace().last() == Some("1"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn la_tache_ne_s_arrete_pas_au_bout_de_trois_jours() {
        let x = xml(r"C:\A & B\better-vibes.exe", "--service", r"PC\Zoé", "2026-01-01T00:00:00");
        assert!(x.contains("<ExecutionTimeLimit>PT0S<"));
        assert!(x.contains(r"C:\A &amp; B\better-vibes.exe"));
        assert!(x.contains(r"PC\Zoé"));
    }

    #[test]
    fn la_connexion_automatique_se_lit() {
        assert!(auto_logon("\r\nHKEY\r\n    AutoAdminLogon    REG_SZ    1\r\n"));
        assert!(!auto_logon("    AutoAdminLogon    REG_SZ    0"));
        assert!(!auto_logon(""));
    }

    /// Contre le vrai planificateur : `cargo test tache_reelle -- --ignored`.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn tache_reelle() {
        let name = "Better Vibes (banc)";
        register(name, 60).unwrap();
        register(name, 90).expect("elle se remplace");
        schtasks(&["/Query", "/TN", name]).unwrap();
        schtasks(&["/Delete", "/F", "/TN", name]).unwrap();
        assert!(schtasks(&["/Query", "/TN", name]).is_err());
    }
}
