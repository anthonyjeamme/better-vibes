//! Voice note → text.
//!
//! Speaking costs less than writing, and above all it doesn't require leaving
//! what you're looking at. It's invariant 4 pushed one notch further: capturing
//! must cost nothing, not even reaching for the keyboard.
//!
//! Transcription happens at DeepInfra. The key lives in the system vault and is
//! read only by this module.

use std::time::Duration;

use crate::projects::SharedStore;

pub const KEY: &str = "deepinfra";

const ENDPOINT: &str = "https://api.deepinfra.com/v1/inference/openai/whisper-large-v3-turbo";
const BOUNDARY: &str = "----betterVibesVoiceNote7f3a91";

/// The multipart body: a few text fields, then the file. Twenty lines aren't
/// worth one more dependency.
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

/// The expected vocabulary, given to Whisper before it listens.
///
/// The problem isn't French: it's that **the trade's jargon is English in every
/// language**. A French speaker says “le hover”, a Portuguese one “o hover”,
/// and a model that doesn't expect it writes it phonetically in the carrier
/// language. `initial_prompt` exists for exactly that.
///
/// Hence a list of **bare terms, with no carrier sentence**: it assumes no
/// spoken language. We add the project's service names, because a proper noun
/// is what a transcriber misses most reliably.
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
        // The gesture this key unlocks — point at an element and speak — is
        // often the first one people try. So the message must say where to go,
        // not just what's missing.
        "Voice needs a DeepInfra API key for this project. Add it in the top-left menu → Project settings."
            .to_string()
    })?;
    let hint = vocabulary(&store, &project_id);
    // Empty = auto-detect. Fixing the language keeps it from switching
    // mid-sentence in speech peppered with English terms — but it's a setting,
    // not an assumption: this tool doesn't speak only one language.
    let lang = crate::settings::get(&store, &project_id, "voiceLanguage");

    tauri::async_runtime::spawn_blocking(move || {
        // The extension must match the container: the service uses it to pick
        // its decoder.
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

        // `http_status_as_error(false)`: without it a 4xx becomes a bare error
        // and **the body is lost**. Yet the body is what says why — invalid key,
        // quota, refused format. We want to read it.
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
