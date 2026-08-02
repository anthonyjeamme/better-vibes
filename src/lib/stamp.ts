/**
 * The timestamp of work. **One generator, here.**
 *
 * There were two — `sv-SE` for tasks, `fr-FR` for captures — and both landed
 * in the same file: `created` in ISO, `updated` in DD/MM/YYYY. Two formats in
 * one header is a sort that breaks and a date no reader can compare.
 *
 *
 * The format is the one that sorts as plain text: `2026-07-31T19:23:50`.
 * Local time — it's what the human reads in the interface, and a UTC time in a
 * file you re-read by hand is a permanent source of mistakes.
 *
 * `sv-SE` isn't an affectation: it's the locale whose short format *is* ISO.
 * The system knows how to format in the right timezone, we don't.
 */
export const stamp = () =>
  new Date().toLocaleString("sv-SE").replace(" ", "T");

/**
 * The same instant, cut down to what can serve as a file identifier.
 *
 * Derived from the stamp rather than drawn at random: the date is enough to
 * tell two apart, and it gives a free chronological ordering in the folder.
 */
export const stampId = (s: string = stamp()) =>
  s.replace(/[^0-9]/g, "");

/**
 * A readable title taken from a dictation.
 *
 * Remarks taken by voice arrive as raw transcription — hesitations, double
 * spaces, sentences that start over. Truncating at 120 characters gave titles
 * cut mid-word, and a task list you could no longer scan. We keep the first
 * sentence, whole, and cut on a word.
 *
 * This is not a summary — it's a clean excerpt of it. The full text stays in
 * the task's request: nothing is lost.
 */
export function shortTitle(text: string, max = 70) {
  const flat = text.replace(/\s+/g, " ").trim();
  const stop = flat.search(/[.!?](\s|$)/);
  const first = stop > 0 ? flat.slice(0, stop) : flat;
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}
