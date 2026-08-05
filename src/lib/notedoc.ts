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

/** A piece of a note: some text, some text in bold, or a file it points at. */
export type Part = string | { path: string; label?: string } | { bold: string };

/**
 * Du gras, écrit de façon à se relire.
 *
 * **La difficulté n'est pas d'écrire `**`, c'est de ne pas abîmer le reste.**
 * Une note est pleine d'étoiles qui ne veulent rien dire — `2 ** 8`, un
 * `SELECT *`, un `a ** b` — et un analyseur trop large les transformerait en
 * gras à la première réouverture. La reconnaissance est donc étroite, et cette
 * fonction est le versant écriture de la même étroitesse : elle ne produit que
 * ce que `parseDoc` saura relire.
 *
 * Deux règles, toutes les deux venues de markdown lui-même :
 *
 * - **Les espaces restent dehors.** `**mot **` n'est pas du gras — la marque
 *   fermante doit coller au texte. Si on les enfermait, la note se rouvrirait
 *   en `**mot **` littéral, et on aurait abîmé le fichier en l'enregistrant.
 * - **Ce qui ne peut pas s'écrire s'écrit sans marque.** Une étoile ou un saut
 *   de ligne à l'intérieur, et il n'existe aucune façon sûre de le dire ici. On
 *   perd alors la mise en forme — jamais le texte. Un fichier qu'on relit mal
 *   est plus grave qu'un mot qui n'est plus en gras.
 */
export function boldly(text: string): string {
  const core = text.trim();
  if (!core || core.includes("*") || core.includes("\n")) return text;
  const lead = text.slice(0, text.length - text.trimStart().length);
  const tail = text.slice(text.trimEnd().length);
  return `${lead}**${core}**${tail}`;
}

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
/**
 * Ce qu'on reconnaît dans une note, et **rien de plus**.
 *
 * Une seule expression pour les deux constructions, parce qu'il n'y a qu'une
 * lecture : deux passes voudraient dire décider laquelle a raison quand elles
 * se recouvrent, et ce genre d'arbitrage se trompe le jour où un chemin
 * contient une étoile.
 *
 * Le gras se lit `**…**` avec trois interdits, tous nécessaires :
 *
 * - **pas d'espace collé aux marques** (`[^*\s]` aux deux bouts) : sans quoi
 *   `2 ** 8` et `a ** b` deviennent du gras à la réouverture. Une note de
 *   travail en est pleine ;
 * - **pas d'étoile à l'intérieur** : `***` et `**a*b**` n'ont pas de lecture
 *   évidente, et deviner ici, c'est deviner sur le fichier de quelqu'un ;
 * - **pas de saut de ligne** : une ligne est une ligne, et une marque restée
 *   ouverte ne doit pas manger le paragraphe suivant.
 *
 * Ce qui ne rentre pas dans ces trois clous reste du texte, tel quel. C'est le
 * seul comportement qui ne perd rien.
 */
const MARKS =
  /(!?)\[([^\]]*)\]\(([^)]+)\)|\*\*([^*\s](?:[^*\n]*[^*\s])?)\*\*/g;

export function parseDoc(md: string): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const m of md.matchAll(MARKS)) {
    if (m.index > at) out.push(md.slice(at, m.index));
    if (m[3] === undefined) {
      out.push({ bold: m[4] });
    } else {
      // An image carries no label — its alt text is not a name — so we only
      // keep one for a link, where somebody chose it.
      const label = m[1] ? "" : m[2];
      out.push(label ? { path: m[3], label } : { path: m[3] });
    }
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
      if ("bold" in part) return boldly(part.bold);
      if (isImage(part.path)) return `![](${part.path})`;
      return `[${part.label || niceName(part.path)}](${part.path})`;
    })
    .join("");
}
