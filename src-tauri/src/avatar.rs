//! The face of the person using the tool.
//!
//! Beside `prefs.json`, in the application's config folder, for the same reason
//! the rest of `prefs` is there: it describes **who is reading**, not the
//! project being read. Two people open the same repository and neither wants
//! the other's face in their `git status`.
//!
//! **A file rather than a key.** It could have been one more entry in
//! `prefs.json` as a `data:` URL, and it would have worked. But that file's
//! whole point is being readable and editable by hand, and twenty kilobytes of
//! base64 on one line ends that. A picture is binary; it gets a binary's
//! treatment.
//!
//! One size, written once: the picture is scaled at the moment it is chosen,
//! never at the moment it is shown. It ends up in a twenty-two pixel circle
//! beside a message — carrying a four-megapixel photograph all the way there
//! would be paid for on every render, forever.

use std::path::PathBuf;

use tauri::Manager;

/// Wide enough for a retina screen at the largest place we show it, and small
/// enough that the whole thing stays under a few tens of kilobytes.
const SIDE: u32 = 128;

fn path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("avatar.png"))
}

fn encoded(app: &tauri::AppHandle) -> Option<String> {
    let bytes = std::fs::read(path(app)?).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        crate::captures::base64(&bytes)
    ))
}

/// The picture, ready to display. `None` when there isn't one — which is the
/// normal state, and the interface draws initials instead.
#[tauri::command(async)]
pub fn avatar_read(app: tauri::AppHandle) -> Option<String> {
    encoded(&app)
}

/// Choose a picture and keep it.
///
/// **`async` is mandatory.** The native picker waits for a human: opened from
/// the main thread it would freeze the whole application while they choose —
/// and decoding a photograph straight afterwards would freeze it again.
#[tauri::command]
pub async fn avatar_pick(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;

        let Some(picked) = app
            .dialog()
            .file()
            .set_title("Choose a picture")
            .add_filter("Images", &["png", "jpg", "jpeg", "webp", "gif", "bmp"])
            .blocking_pick_file()
            .and_then(|f| f.into_path().ok())
        else {
            // Cancelled: nothing is touched, and what was there is what comes
            // back.
            return Ok(encoded(&app));
        };

        let img = image::open(&picked).map_err(|e| format!("unreadable image: {e}"))?;
        // Square, and taken from the middle: a portrait cropped from the top
        // left is a picture of someone's shoulder.
        let (w, h) = (img.width(), img.height());
        let side = w.min(h);
        let square = img.crop_imm((w - side) / 2, (h - side) / 2, side, side);

        let out = path(&app).ok_or("config folder not found")?;
        square
            .thumbnail(SIDE, SIDE)
            .save_with_format(&out, image::ImageFormat::Png)
            .map_err(|e| format!("cannot write: {e}"))?;

        Ok(encoded(&app))
    })
    .await
    .map_err(|e| format!("choosing the picture was interrupted: {e}"))?
}

/// Removes it. Back to initials, which is a fallback and not an absence.
#[tauri::command(async)]
pub fn avatar_clear(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(p) = path(&app) {
        match std::fs::remove_file(p) {
            Ok(()) => {}
            // Already gone: that's the state we were asked for.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot remove: {e}")),
        }
    }
    Ok(())
}
