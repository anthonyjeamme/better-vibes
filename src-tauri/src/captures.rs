//! Captures: an observation becomes work.
//!
//! Charter, invariant 4 — **capturing costs nothing**. One field, some text,
//! nothing required. What sets a capture apart from a scratch note is the
//! **context attached automatically**: where it was taken from. That is
//! exactly what the human would otherwise have to re-explain to an agent.
//!
//! Storage: a single markdown file, append-only, in the repo (§6). Readable by
//! hand, greppable, versioned, and readable by any agent without a protocol.
//! protocole.

use std::io::Write;

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "captures.md";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    /// The timestamp serves as identity: you don't capture twice in the same
    /// second, and it stays readable in the file.
    pub stamp: String,
    pub context: String,
    pub text: String,
    /// Relative path to the shot, extracted from the markdown line.
    pub shot: String,
    /// Le but auquel elle est rattachée, s'il y en a un.
    ///
    /// Une remarque jetée sur un but lui appartient — sans ce lien, elle
    /// retomberait dans le tas du projet et il faudrait la retrouver à la main
    /// pour la découper. Vide reste le cas courant : une capture prise sur une
    /// page n'appartient à aucun but, personne ne sait lequel à ce moment-là.
    ///
    /// **Elle reste comptée avec les autres.** Être rattachée dit *où* elle
    /// appartient, pas qu'elle est traitée — elle attend toujours un humain.
    #[serde(default)]
    pub task: String,
    /// The same context, but usable: URL, selector, coordinates.
    ///
    /// The line above is written for a human; this one for the machine. Two
    /// forms of the same fact, never two sources — that's what lets us **go
    /// back** to the spot without parsing a sentence.
    pub data: String,
}

/// Re-reads the captures file. Written append-only, so we return the most
/// recent first — that's the one you want to deal with.
#[tauri::command]
pub fn captures_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Result<Vec<Capture>, String> {
    let root = store
        .lock()
        .unwrap()
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;

    let raw = match std::fs::read_to_string(root.join(DIR).join(FILE)) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot read: {e}")),
    };

    let mut out = Vec::new();
    for block in raw.split("\n## ").skip(1) {
        let mut lines = block.lines();
        let stamp = lines.next().unwrap_or("").trim().to_string();
        let mut context = String::new();
        let mut data = String::new();
        let mut shot = String::new();
        let mut task = String::new();
        let mut body = Vec::new();
        for line in lines {
            let t = line.trim();
            if let Some(c) = t.strip_prefix("<!-- contexte -->") {
                context = c.trim().to_string();
            } else if let Some(b) = t.strip_prefix("<!-- but -->") {
                task = b.trim().to_string();
            } else if let Some(d) = t.strip_prefix("<!-- repere -->") {
                data = d.trim().trim_end_matches("-->").trim().to_string();
            } else if let Some(rest) = t.strip_prefix("![](") {
                shot = rest.trim_end_matches(')').to_string();
            } else {
                body.push(line);
            }
        }
        let text = body.join("\n").trim().to_string();
        if !text.is_empty() {
            out.push(Capture {
                stamp,
                context,
                text,
                shot,
                data,
                task,
            });
        }
    }

    out.reverse();
    Ok(out)
}

/// Base64 with no dependency: it's twenty lines, and we only encode thumbnails
/// of a few kilobytes.
pub fn base64(data: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(A[(n >> 18) as usize & 63] as char);
        out.push(A[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            A[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            A[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// A thumbnail of a capture's shot, as a `data:` ready to display.
///
/// We go through here rather than the asset protocol: that would mean a
/// security setting and a file scope to keep up to date, for a need that
/// amounts to showing a three-hundred-pixel image.
#[tauri::command]
pub async fn capture_shot(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
) -> Result<String, String> {
    // The path comes from the captures file, so from disk — but we don't let it
    // out of the intended folder for all that.
    if !path.starts_with("captures/") || path.contains("..") {
        return Err("path refused".into());
    }
    let root = store
        .lock()
        .unwrap()
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    let full = root.join(DIR).join(&path);

    tauri::async_runtime::spawn_blocking(move || {
        let img = image::open(&full).map_err(|e| format!("unreadable image: {e}"))?;
        let thumb = img.thumbnail(360, 240);
        let mut buf = std::io::Cursor::new(Vec::new());
        thumb
            .write_to(&mut buf, image::ImageFormat::Png)
            .map_err(|e| format!("cannot encode: {e}"))?;
        Ok(format!("data:image/png;base64,{}", base64(&buf.into_inner())))
    })
    .await
    .map_err(|e| format!("vignette interrompue : {e}"))?
}

/// Deletes a capture, and the shot that came with it.
///
/// The timestamp serves as identity: that's what makes the operation safe
/// without putting a technical identifier into a file made to be read.
#[tauri::command]
pub fn capture_delete(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    stamp: String,
) -> Result<(), String> {
    let root = store
        .lock()
        .unwrap()
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;

    let dir = root.join(DIR);
    let path = dir.join(FILE);
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("cannot read: {e}"))?;

    let mut parts = raw.split("\n## ");
    // Whatever precedes the first capture is kept as it is.
    let mut out = parts.next().unwrap_or("").to_string();
    let mut removed = false;

    for block in parts {
        let head = block.lines().next().unwrap_or("").trim();
        if head == stamp.trim() && !removed {
            removed = true;
            // The shot goes with it — **unless a task still shows it**.
            //
            // Since a task copies the shot's path, the capture is no longer its
            // sole owner: erasing it would break a live link. An orphan costs a
            // few kilobytes, a dead link costs the trust you had in all the
            // others.
            let kept = crate::tasks::list_of(&store, &project_id)
                .into_iter()
                .map(|t| t.shot)
                .filter(|s| !s.is_empty())
                .collect::<std::collections::HashSet<_>>();

            for line in block.lines() {
                if let Some(rest) = line.trim().strip_prefix("![](") {
                    let rel = rest.trim_end_matches(')');
                    if rel.starts_with("captures/") && !rel.contains("..") && !kept.contains(rel) {
                        let _ = std::fs::remove_file(dir.join(rel));
                    }
                }
            }
            continue;
        }
        out.push_str("\n## ");
        out.push_str(block);
    }

    if !removed {
        return Err("capture introuvable".into());
    }
    crate::fsx::write_atomic(&path, out).map_err(|e| format!("cannot write: {e}"))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureInput {
    pub text: String,
    /// Where it was taken from. Empty if captured outside the preview.
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub service: String,
    /// The exact spot pointed at in the page, and the size of the view at that
    /// moment. “Top right” means nothing without it.
    #[serde(default)]
    pub spot: String,
    /// The usable marker, in compact JSON. Written in an HTML comment: invisible
    /// when reading the markdown, greppable, and enough to go back to the spot.
    #[serde(default)]
    pub data: String,
    /// Relative path to the shot of the spot, if there is one.
    #[serde(default)]
    pub shot: String,
    /// L'identifiant du but auquel la rattacher. Vide : elle va au tas.
    #[serde(default)]
    pub task: String,
}

/// `stamp` is supplied by the interface: the system knows how to format a date
/// in the user's language and timezone, we don't.
#[tauri::command]
pub fn capture_create(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    capture: CaptureInput,
    stamp: String,
) -> Result<(), String> {
    let text = capture.text.trim();
    if text.is_empty() {
        return Err("capture vide".into());
    }

    let root = store
        .lock()
        .unwrap()
        .get(&project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;

    let dir = root.join(DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;
    let path = dir.join(FILE);

    let mut entry = String::new();
    entry.push_str(&format!("\n## {stamp}\n"));
    if !capture.url.is_empty() || !capture.spot.is_empty() {
        let service = if capture.service.is_empty() {
            String::new()
        } else {
            format!("{} · ", capture.service)
        };
        let spot = if capture.spot.is_empty() {
            String::new()
        } else {
            format!(" · {}", capture.spot.trim())
        };
        entry.push_str(&format!(
            "<!-- contexte --> {service}{}{spot}\n",
            capture.url
        ));
    }
    // Un commentaire HTML, comme le contexte et le repère : invisible à la
    // lecture du markdown, greppable, et à côté du texte plutôt que dedans.
    if !capture.task.is_empty() {
        entry.push_str(&format!("<!-- but --> {}
", capture.task.trim()));
    }
    if !capture.data.is_empty() {
        // A single line, no newline: the comment must stay invisible and the
        // file must stay readable line by line.
        let compact = capture.data.replace(['\n', '\r'], " ");
        entry.push_str(&format!("<!-- repere --> {compact}\n"));
    }
    if !capture.shot.is_empty() {
        // In ordinary markdown, not in a comment: the shot must be visible when
        // reading the file, including outside the application.
        entry.push_str(&format!("\n![]({})\n", capture.shot));
    }
    entry.push('\n');
    entry.push_str(text);
    entry.push('\n');

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("cannot open: {e}"))?;

    file.write_all(entry.as_bytes())
        .map_err(|e| format!("cannot write: {e}"))
}
