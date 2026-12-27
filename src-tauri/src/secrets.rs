//! The vault.
//!
//! An API key has no business in a file in the repository. §6 says **work**
//! lives in versioned files — a secret is not work, and versioning it would
//! mean publishing it. So we go through the system's credential store (the
//! Credential Manager on Windows), encrypted by the user's session.
//!
//!
//! The rule held here: **a secret never reaches the interface.** We answer
//! “there is one” or “there isn't one”. There is no command that returns its
//! value — only the Rust code that uses it reads it.

const SERVICE: &str = "better-vibes";

fn entry(project_id: &str, name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &format!("{project_id}/{name}"))
        .map_err(|e| format!("coffre indisponible : {e}"))
}

/// Internal read. Deliberately not a command.
pub fn read(project_id: &str, name: &str) -> Result<String, String> {
    let value = entry(project_id, name)?
        .get_password()
        .map_err(|_| format!("no “{name}” key for this project"))?;
    Ok(value.trim().to_string())
}

/// Écriture et suppression internes, pour `vault.rs`.
pub fn write(project_id: &str, name: &str, value: &str) -> Result<(), String> {
    entry(project_id, name)?
        .set_password(value)
        .map_err(|e| format!("cannot write to the vault: {e}"))
}

pub fn remove(project_id: &str, name: &str) -> Result<(), String> {
    match entry(project_id, name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("suppression impossible : {e}")),
    }
}

/* **Les trois sont `async`, et ce n'est pas de la décoration.**
 *
 * Le coffre n'est pas un fichier : chaque appel est un aller-retour vers un
 * service du système, hors de notre processus. Une commande déclarée sans
 * `async` s'exécute sur le fil de l'interface — c'est le défaut de Tauri — et
 * une attente hors processus posée là est exactement ce qui gelait
 * l'application deux fois par jour ailleurs dans ce code (voir `agent::spawn_writer`).
 *
 * `spawn_blocking` et pas seulement `async` : le corps bloque pour de vrai, et
 * le laisser sur un fil de l'exécuteur asynchrone déplacerait la panne au lieu
 * de l'enlever. Même motif que `pick_project` et `deploy_branches`. */

#[tauri::command]
pub async fn secret_set(project_id: String, name: String, value: String) -> Result<(), String> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err("empty key".into());
    }
    tauri::async_runtime::spawn_blocking(move || write(&project_id, &name, &value))
        .await
        .map_err(|e| format!("écriture au coffre interrompue : {e}"))?
}

#[tauri::command]
pub async fn secret_clear(project_id: String, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || remove(&project_id, &name))
        .await
        .map_err(|e| format!("suppression au coffre interrompue : {e}"))?
}

/// Presence only.
#[tauri::command]
pub async fn secret_present(project_id: String, name: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        entry(&project_id, &name)
            .map(|e| e.get_password().is_ok())
            .unwrap_or(false)
    })
    .await
    // Le coffre n'a pas répondu : on ne peut pas affirmer qu'une clé est là.
    .unwrap_or(false)
}
