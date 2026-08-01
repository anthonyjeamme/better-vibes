//! Captures : une observation devient du travail.
//!
//! Charte, invariant 4 — **la capture ne coûte rien**. Un champ, du texte, rien
//! d'obligatoire. Ce qui distingue une capture d'une note en vrac, c'est le
//! **contexte joint automatiquement** : d'où elle a été prise. C'est
//! exactement ce que l'humain devrait sinon réexpliquer à un agent.
//!
//! Stockage : un seul fichier markdown en ajout, dans le repo (§6). Lisible à
//! la main, greppable, versionné, et lisible par n'importe quel agent sans
//! protocole.

use std::io::Write;

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "captures.md";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    /// L'horodatage sert d'identité : on ne capture pas deux fois la même
    /// seconde, et ça reste lisible dans le fichier.
    pub stamp: String,
    pub context: String,
    pub text: String,
    /// Chemin relatif de la photo, extrait de la ligne markdown.
    pub shot: String,
    /// Le même contexte, mais exploitable : URL, sélecteur, coordonnées.
    ///
    /// La ligne au-dessus est écrite pour un humain ; celle-ci pour la machine.
    /// Deux formes du même fait, jamais deux sources — c'est ce qui permet de
    /// **retourner** à l'endroit sans avoir à analyser une phrase.
    pub data: String,
}

/// Relit le fichier de captures. Écrit en ajout, donc on rend la plus récente
/// en premier — c'est celle qu'on veut traiter.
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
        let mut body = Vec::new();
        for line in lines {
            let t = line.trim();
            if let Some(c) = t.strip_prefix("<!-- contexte -->") {
                context = c.trim().to_string();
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
            });
        }
    }

    out.reverse();
    Ok(out)
}

/// Base64 sans dépendance : c'est vingt lignes, et on n'encode que des
/// vignettes de quelques kilo-octets.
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

/// Une vignette de la photo d'une capture, en `data:` prêt à afficher.
///
/// On passe par ici plutôt que par le protocole d'actifs : ça éviterait un
/// réglage de sécurité et une portée de fichiers à tenir à jour, pour un besoin
/// qui se résume à montrer une image de trois cents pixels.
#[tauri::command]
pub async fn capture_shot(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    path: String,
) -> Result<String, String> {
    // Le chemin vient du fichier de captures, donc du disque — mais on ne le
    // laisse pas sortir du dossier prévu pour autant.
    if !path.starts_with("captures/") || path.contains("..") {
        return Err("chemin refusé".into());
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

/// Supprime une capture, et la photo qui l'accompagnait.
///
/// L'horodatage sert d'identité : c'est ce qui rend l'opération sûre sans
/// introduire d'identifiant technique dans un fichier fait pour être lu.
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
    // Ce qui précède la première capture est conservé tel quel.
    let mut out = parts.next().unwrap_or("").to_string();
    let mut removed = false;

    for block in parts {
        let head = block.lines().next().unwrap_or("").trim();
        if head == stamp.trim() && !removed {
            removed = true;
            // La photo s'en va avec — **sauf si une tâche la montre encore**.
            //
            // Depuis qu'une tâche recopie le chemin de la photo, la capture
            // n'en est plus l'unique propriétaire : l'effacer casserait un lien
            // vivant. Un orphelin coûte quelques kilo-octets, un lien mort
            // coûte la confiance dans tous les autres.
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
    std::fs::write(&path, out).map_err(|e| format!("cannot write: {e}"))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureInput {
    pub text: String,
    /// D'où elle a été prise. Vide si capturée hors aperçu.
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub service: String,
    /// L'endroit exact désigné dans la page, et la taille de la vue à ce
    /// moment-là. « En haut à droite » ne veut rien dire sans elle.
    #[serde(default)]
    pub spot: String,
    /// Le repère exploitable, en JSON compact. Écrit dans un commentaire HTML :
    /// invisible à la lecture du markdown, greppable, et suffisant pour
    /// retourner sur place.
    #[serde(default)]
    pub data: String,
    /// Chemin relatif de la photo de l'endroit, s'il y en a une.
    #[serde(default)]
    pub shot: String,
}

/// `stamp` est fourni par l'interface : le système sait formater une date dans
/// la langue et le fuseau de l'utilisateur, pas nous.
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
    if !capture.data.is_empty() {
        // Une seule ligne, sans retour : le commentaire doit rester invisible
        // et le fichier rester relisible ligne à ligne.
        let compact = capture.data.replace(['\n', '\r'], " ");
        entry.push_str(&format!("<!-- repere --> {compact}\n"));
    }
    if !capture.shot.is_empty() {
        // En markdown ordinaire, pas dans un commentaire : la photo doit se
        // voir quand on lit le fichier, y compris hors de l'application.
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
