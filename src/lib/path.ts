/**
 * The last segment of a path — the name you actually read.
 *
 * **Both separators.** Splitting on `/` alone is right on Unix and silently
 * wrong on Windows: `C:\Users\me\shot.png` comes back whole, so a chip meant to
 * show a file name showed eighty characters of path instead. It didn't look
 * like a bug, it looked like a design choice.
 */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/**
 * The name without the stamp we put in front of it.
 *
 * `attachment_write` prefixes a millisecond timestamp so two pastes of the same
 * picture don't collide. Useful on disk, noise on a chip: it pushed the only
 * informative part — `paste.txt` — out of a pill sized for a name.
 *
 * Ten digits at least, so a file genuinely called `2024-report.pdf` keeps its
 * year.
 */
export function niceName(path: string): string {
  return baseName(path).replace(/^\d{10,}-/, "");
}

/** Does this path name something we know how to show? Mirrors `SHOWABLE`. */
export function isImage(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
}
