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

/** Does this path name something we know how to show? Mirrors `SHOWABLE`. */
export function isImage(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
}
