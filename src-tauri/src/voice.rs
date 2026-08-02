//! Note vocale → texte.
//!
//! Parler coûte moins cher qu'écrire, et surtout ça ne demande pas de quitter
//! ce qu'on regarde. C'est l'invariant 4 poussé un cran plus loin : la capture
//! ne doit rien coûter, pas même le passage au clavier.
//!
//! La transcription se fait chez DeepInfra. La clé vit dans le coffre du
//! système et n'est lue que par ce module.

use std::time::Duration;

use crate::projects::SharedStore;

pub const KEY: &str = "deepinfra";

const ENDPOINT: &str = "https://api.deepinfra.com/v1/inference/openai/whisper-large-v3-turbo";
const BOUNDARY: &str = "----betterVibesVoiceNote7f3a91";

/// Le corps multipart : quelques champs texte, puis le fichier. Vingt lignes,
/// ça ne vaut pas une dépendance de plus.
fn multipart(fields: &[(&str, &str)], filename: &str, mime: &str, audio: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(audio.len() + 1024);
    for (name, value) in fields {
        body.extend_from_slice(
            format!(
                "--{BOUNDARY}\r\n\
                 Content-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{BOUNDARY}\r\n\
             Content-Disposition: form-data; name=\"audio\"; filename=\"{filename}\"\r\n\
             Content-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio);
    body.extend_from_slice(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());
    body
}

/// Le vocabulaire attendu, donné à Whisper avant qu'il écoute.
///
/// Le problème n'est pas le français : c'est que **le jargon du métier est en
/// anglais dans toutes les langues**. Un francophone dit « le hover », un
/// lusophone dit « o hover », et un modèle qui ne s'y attend pas l'écrit
/// phonétiquement dans la langue porteuse. `initial_prompt` sert exactement à
/// ça.
///
/// D'où une liste de **termes nus, sans phrase porteuse** : elle ne suppose
/// aucune langue parlée. On y ajoute les noms des services du projet, parce
/// qu'un nom propre est ce qu'un transcripteur rate le plus sûrement.
fn vocabulary(store: &SharedStore, project_id: &str) -> String {
    const TERMS: &str = "hover, padding, margin, wording, layout, primary, secondary, flex, grid, \
scroll, toggle, sidebar, modal, dropdown, placeholder, border-radius, background, responsive, \
breakpoint, viewport, props, state, build, commit, branch, API, endpoint, backend, frontend";

    let names = crate::services::read(store, project_id)
        .map(|list| {
            list.iter()
                .map(|s| s.name.clone())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();

    if names.is_empty() {
        TERMS.to_string()
    } else {
        format!("{TERMS}, {names}")
    }
}

#[tauri::command]
pub async fn voice_transcribe(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    audio: Vec<u8>,
    mime: String,
) -> Result<String, String> {
    if audio.is_empty() {
        return Err("enregistrement vide".into());
    }

    let key = crate::secrets::read(&project_id, KEY).map_err(|_| {
        // Le geste que cette clé débloque — pointer un élément et parler — est
        // souvent le premier qu'on essaie. Le message doit donc dire où aller,
        // pas seulement ce qui manque.
        "Voice needs a DeepInfra API key for this project. Add it in the top-left menu → Project settings."
            .to_string()
    })?;
    let hint = vocabulary(&store, &project_id);
    // Vide = détection automatique. Fixer la langue évite qu'elle bascule au
    // milieu d'une phrase truffée de termes anglais — mais c'est un réglage,
    // pas une hypothèse : cet outil ne parle pas qu'une langue.
    let lang = crate::settings::get(&store, &project_id, "voiceLanguage");

    tauri::async_runtime::spawn_blocking(move || {
        // L'extension doit correspondre au conteneur : le service s'en sert
        // pour choisir son décodeur.
        let ext = mime
            .split(';')
            .next()
            .and_then(|m| m.rsplit('/').next())
            .unwrap_or("webm")
            .to_string();
        let mut fields: Vec<(&str, &str)> = vec![("initial_prompt", &hint)];
        if !lang.is_empty() {
            fields.push(("language", &lang));
        }
        let body = multipart(&fields, &format!("note.{ext}"), &mime, &audio);

        // `http_status_as_error(false)` : sans ça, une 4xx devient une erreur
        // sèche et **le corps est perdu**. Or c'est lui qui dit pourquoi —
        // clé invalide, quota, format refusé. On veut le lire.
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(90)))
            .http_status_as_error(false)
            .build()
            .into();

        let mut resp = agent
            .post(ENDPOINT)
            .header("Authorization", &format!("bearer {key}"))
            .header(
                "Content-Type",
                &format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .send(&body[..])
            .map_err(|e| format!("appel impossible : {e}"))?;

        let status = resp.status();
        let text = resp
            .body_mut()
            .read_to_string()
            .map_err(|e| format!("unreadable answer: {e}"))?;

        if !status.is_success() {
            let detail = text.trim();
            return Err(if detail.is_empty() {
                format!("DeepInfra answered {status}")
            } else {
                format!("DeepInfra answered {status}: {detail}")
            });
        }

        let parsed: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("unreadable answer: {e}"))?;

        let said = parsed
            .get("text")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();

        if said.is_empty() {
            return Err("nothing could be made out in this recording".into());
        }
        Ok(said)
    })
    .await
    .map_err(|e| format!("transcription interrupted: {e}"))?
}
