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

#[tauri::command]
pub fn secret_set(project_id: String, name: String, value: String) -> Result<(), String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("empty key".into());
    }
    entry(&project_id, &name)?
        .set_password(value)
        .map_err(|e| format!("cannot write to the vault: {e}"))
}

#[tauri::command]
pub fn secret_clear(project_id: String, name: String) -> Result<(), String> {
    match entry(&project_id, &name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("suppression impossible : {e}")),
    }
}

/// Presence only.
#[tauri::command]
pub fn secret_present(project_id: String, name: String) -> bool {
    entry(&project_id, &name)
        .map(|e| e.get_password().is_ok())
        .unwrap_or(false)
}
