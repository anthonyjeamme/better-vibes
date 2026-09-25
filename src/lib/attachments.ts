import { invoke } from "@tauri-apps/api/core";

/**
 * **Des fichiers collés, écrits dans `attachments/`.** Rend où ils ont
 * atterri, pour que l'éditeur les nomme à l'endroit du curseur.
 *
 * Un fichier que le disque refuse est laissé de côté plutôt que de faire
 * échouer les autres : on colle trois images, on en perd une, pas trois.
 */
export async function writeAttachments(projectId: string, files: File[]): Promise<string[]> {
  const paths: string[] = [];
  for (const f of files) {
    const p = await invoke<string>("attachment_write", {
      projectId,
      name: f.name || "collage.png",
      bytes: Array.from(new Uint8Array(await f.arrayBuffer())),
    }).catch(() => "");
    if (p) paths.push(p);
  }
  return paths;
}

/** Un pavé collé reste dans le texte : là où on l'écrit, il est la demande. */
export const NEVER_BLOB = {
  lines: Number.MAX_SAFE_INTEGER,
  chars: Number.MAX_SAFE_INTEGER,
};
