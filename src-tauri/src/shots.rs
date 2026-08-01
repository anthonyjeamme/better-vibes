//! La preuve visuelle.
//!
//! Un sélecteur pourrit quand le code bouge, des coordonnées pourrissent quand
//! la mise en page bouge. **Une image ne pourrit pas** — elle reste exactement
//! ce que l'humain avait sous les yeux au moment où il a parlé.
//!
//! Et pour tout ce qui est visuel — c'est mal aligné, ça déborde, c'est illisible
//! — l'image *est* le contenu : aucune phrase ne la remplace.
//!
//! Deux règles tenues ici :
//!   - **on rogne sur l'élément**, jamais la page entière. Une pleine page pèse
//!     dix fois plus pour dire dix fois moins, et le dépôt garde tout à jamais ;
//!   - une capture dit ce qui était vrai **à ce moment-là**. Elle est datée, et
//!     rien ne la présente comme l'état courant.

use std::path::PathBuf;

use image::{ImageEncoder, ImageFormat};

const DIR: &str = ".better-vibes";
const SUB: &str = "captures";

/// Marge autour de l'élément, en pixels physiques. Un bouton rogné au ras de
/// son bord ne se resitue pas : il faut voir ce qu'il y a autour.
const MARGIN: i64 = 24;

/// Côté maximal de l'image écrite. Au-delà on réduit — un élément plein écran
/// n'a pas besoin d'être archivé en pleine résolution.
const MAX_SIDE: u32 = 1400;

/// Rogne l'écran sur un rectangle et écrit le PNG. Rend le chemin relatif à la
/// racine du projet, tel qu'il ira dans le fichier de captures.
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

    // Le moniteur qui contient le point visé, pas le principal : sur deux
    // écrans, la fenêtre n'est pas forcément sur celui de gauche.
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

    // Coordonnées écran -> coordonnées image, marge comprise, puis bornage.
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
