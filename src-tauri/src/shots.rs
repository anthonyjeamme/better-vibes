//! Visual evidence.
//!
//! A selector rots when the code moves, coordinates rot when the layout moves.
//! **An image doesn't rot** — it stays exactly what the human had in front of
//! them when they spoke.
//!
//! And for anything visual — it's misaligned, it overflows, it's unreadable —
//! the image *is* the content: no sentence replaces it.
//!
//! Two rules held here:
//!   - **we crop to the element**, never the whole page. A full page weighs ten
//!     times more to say ten times less, and the repository keeps it forever;
//!   - a capture says what was true **at that moment**. It is dated, and
//!     nothing presents it as the current state.

use std::path::PathBuf;

use image::{ImageEncoder, ImageFormat};

const DIR: &str = ".better-vibes";
const SUB: &str = "captures";

/// Margin around the element, in physical pixels. A button cropped flush with
/// its edge can't be placed again: you need to see what's around it.
const MARGIN: i64 = 24;

/// Maximum side of the written image. Beyond that we scale down — a full-screen
/// element doesn't need archiving at full resolution.
const MAX_SIDE: u32 = 1400;

/// Crops the screen to a rectangle and writes the PNG. Returns the path
/// relative to the project root, as it will go into the captures file.
pub fn grab(
    root: &std::path::Path,
    stamp_slug: &str,
    x: i64,
    y: i64,
    w: i64,
    h: i64,
) -> Result<String, String> {
    if w <= 0 || h <= 0 {
        return Err("rectangle vide".into());
    }

    // The monitor holding the target point, not the primary one: on two
    // screens, the window isn't necessarily on the left-hand one.
    let monitors = xcap::Monitor::all().map_err(|e| format!("unreadable screens: {e}"))?;
    let monitor = monitors
        .into_iter()
        .find(|m| {
            let (mx, my) = (m.x().unwrap_or(0) as i64, m.y().unwrap_or(0) as i64);
            let (mw, mh) = (m.width().unwrap_or(0) as i64, m.height().unwrap_or(0) as i64);
            x >= mx && x < mx + mw && y >= my && y < my + mh
        })
        .ok_or("no screen contains this point")?;

    let ox = monitor.x().unwrap_or(0) as i64;
    let oy = monitor.y().unwrap_or(0) as i64;
    let shot = monitor
        .capture_image()
        .map_err(|e| format!("capture impossible : {e}"))?;

    // Screen coordinates -> image coordinates, margin included, then clamped.
    let (iw, ih) = (shot.width() as i64, shot.height() as i64);
    let left = (x - ox - MARGIN).clamp(0, iw.saturating_sub(1));
    let top = (y - oy - MARGIN).clamp(0, ih.saturating_sub(1));
    let right = (x - ox + w + MARGIN).clamp(left + 1, iw);
    let bottom = (y - oy + h + MARGIN).clamp(top + 1, ih);

    let cropped = image::imageops::crop_imm(
        &shot,
        left as u32,
        top as u32,
        (right - left) as u32,
        (bottom - top) as u32,
    )
    .to_image();

    let cropped = if cropped.width().max(cropped.height()) > MAX_SIDE {
        let ratio = MAX_SIDE as f32 / cropped.width().max(cropped.height()) as f32;
        image::imageops::resize(
            &cropped,
            (cropped.width() as f32 * ratio) as u32,
            (cropped.height() as f32 * ratio) as u32,
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        cropped
    };

    let dir = root.join(DIR).join(SUB);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create: {e}"))?;

    let name = format!("{stamp_slug}.png");
    let path: PathBuf = dir.join(&name);

    let file = std::fs::File::create(&path).map_err(|e| format!("cannot write: {e}"))?;
    let encoder = image::codecs::png::PngEncoder::new_with_quality(
        std::io::BufWriter::new(file),
        image::codecs::png::CompressionType::Best,
        image::codecs::png::FilterType::Adaptive,
    );
    encoder
        .write_image(
            cropped.as_raw(),
            cropped.width(),
            cropped.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("cannot encode: {e}"))?;

    let _ = ImageFormat::Png;
    Ok(format!("{SUB}/{name}"))
}
