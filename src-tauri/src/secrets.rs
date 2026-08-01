//! Le coffre.
//!
//! Une clé d'API n'a rien à faire dans un fichier du dépôt. Le §6 dit que **le
//! travail** vit dans des fichiers versionnés — un secret n'est pas du travail,
//! et le versionner serait le publier. On passe donc par le magasin
//! d'identifiants du système (Gestionnaire d'identifiants sous Windows),
//! chiffré par la session de l'utilisateur.
//!
//! Règle tenue ici : **un secret ne remonte jamais à l'interface.** On répond
//! « il y en a un » ou « il n'y en a pas ». Il n'existe pas de commande qui
//! rende sa valeur — seul le code Rust qui s'en sert le lit.

const SERVICE: &str = "better-vibes";

fn entry(project_id: &str, name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &format!("{project_id}/{name}"))
        .map_err(|e| format!("coffre indisponible : {e}"))
}

/// Lecture interne. Volontairement pas une commande.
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

/// Présence seulement.
#[tauri::command]
pub fn secret_present(project_id: String, name: String) -> bool {
    entry(&project_id, &name)
        .map(|e| e.get_password().is_ok())
        .unwrap_or(false)
}
