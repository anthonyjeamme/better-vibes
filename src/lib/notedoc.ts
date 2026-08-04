/**
 * A note, between the editor and the file.
 *
 * The editor holds nodes — paragraphs and attachments. The file holds markdown.
 * Two shapes for the same thing, so the two directions live **in one file, next
 * to each other**: a note that reopens wrong is a note you stop trusting, and
 * a round trip breaks the day one of the two is fixed alone.
 *
 * Markdown rather than a format of our own, because the file goes into the
 * repository (charter §6): it must be readable by hand, greppable, and
 * displayable by anything that reads markdown — starting with the agent, and
 * with the forge where the repo lands.
 */
// L'extension est écrite, comme dans `refs.ts` : c'est ce qui permet à
// `node --experimental-strip-types` d'exécuter ce fichier tel quel, et c'est
// toute la raison pour laquelle il vit à part. Vite et `tsc` l'acceptent tous
// les deux (`allowImportingTsExtensions`). Sans elle, `scripts/try-notedoc.ts`
// ne démarre pas.
import { isImage, niceName } from "./path.ts";

/** A piece of a note: some text, or a file it points at. */
export type Part = string | { path: string; label?: string };

/**
 * Both markdown ways of pointing at a file.
 *
 * `![](…)` for an image, `[name](…)` for the rest — and we read either, from
 * whoever wrote it. A PDF filed as an image shows up as a broken picture on a
 * forge; the distinction costs one line and is the difference between a note
 * that displays and one that apologises.
 *
 * The label is kept, not thrown away and rebuilt from the filename: a task is
 * `20260803120001.md` on disk, and that is exactly the identifier nobody can
 * read. What was written stays written.
 */
const POINTS_AT = /(!?)[[]([^[]]*)[]][(]([^)]+)[)]/g;

export function parseDoc(md: string): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const m of md.matchAll(POINTS_AT)) {
    if (m.index > at) out.push(md.slice(at, m.index));
    // An image carries no label — its alt text is not a name — so we only keep
    // one for a link, where somebody chose it.
    const label = m[1] ? "" : m[2];
    out.push(label ? { path: m[3], label } : { path: m[3] });
    at = m.index + m[0].length;
  }
  if (at < md.length) out.push(md.slice(at));
  return out;
}

/**
 * The document back into markdown.
 *
 * **From the parts, not from a string.** It used to take the editor's flat text
 * and hunt for the paths inside it — which broke as soon as one path was the
 * head of another, and could never have carried a label. The editor knows what
 * its nodes are; asking it costs nothing and removes a whole class of bug.
 */
export function formatDoc(parts: Part[]): string {
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (isImage(part.path)) return `![](${part.path})`;
      return `[${part.label || niceName(part.path)}](${part.path})`;
    })
    .join("");
}
