/**
 * Chercher dans ce qui est déjà affiché.
 *
 * **Rien n'est modifié.** Une note de deux cents lignes n'a aucun moyen d'être
 * fouillée, et la façon évidente de le régler — découper les nœuds de texte
 * pour marquer les trouvailles — ferait passer une recherche pour une
 * modification : le document devient sale, l'enregistrement part, l'annulation
 * se remplit de coups qu'on n'a pas donnés. Chercher n'est pas écrire.
 *
 * On passe donc par l'API de surlignage du navigateur : des `Range` posés sur
 * le DOM déjà rendu, nommés, et peints par une règle CSS. Le document Lexical
 * n'est pas touché, la sélection non plus — donc le champ de recherche garde le
 * focus, ce qu'une vraie sélection lui aurait pris à chaque occurrence.
 *
 * Si le navigateur ne la connaît pas, on ne surligne rien et on se contente
 * d'amener l'occurrence à l'écran. C'est dégradé, ce n'est pas cassé.
 */

/** Toutes les occurrences, et laquelle est celle du moment. */
export type Found = { count: number; at: number };

/** Le tout-venant, et celle qu'on regarde. Deux noms, deux couleurs. */
const ALL = "find-all";
const ONE = "find-at";

type Registry = { set(name: string, h: object): void; delete(name: string): void };

function registry(): Registry | null {
  const css = (globalThis as { CSS?: { highlights?: Registry } }).CSS;
  return css?.highlights ?? null;
}

function highlight(rs: Range[]): object | null {
  const H = (globalThis as { Highlight?: new (...r: Range[]) => object }).Highlight;
  return H && rs.length > 0 ? new H(...rs) : null;
}

/**
 * Les occurrences, dans l'ordre du document.
 *
 * Nœud de texte par nœud de texte, donc **une trouvaille ne traverse pas deux
 * nœuds** : un mot dont la moitié est en gras ne sera pas trouvé. C'est la
 * limite, elle est assumée — la traiter voudrait dire recoller tout le document
 * en une chaîne et retrouver ensuite à quel nœud appartient chaque caractère,
 * pour un cas qui ne se présente qu'au milieu d'une mise en forme.
 */
function spots(root: HTMLElement, needle: string): Range[] {
  const out: Range[] = [];
  const low = needle.toLowerCase();
  if (!low) return out;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = (n.textContent ?? "").toLowerCase();
    for (let at = text.indexOf(low); at !== -1; at = text.indexOf(low, at + low.length)) {
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + low.length);
      out.push(r);
    }
  }
  return out;
}

/**
 * Surligne tout, met en avant la `nth`, et l'amène à l'écran.
 *
 * `nth` tourne : au-delà de la dernière on revient à la première, en deçà de la
 * première on repart de la dernière. C'est ce que fait toute barre de
 * recherche, et c'est ce qui permet d'appuyer sur Entrée sans compter.
 */
export function findIn(root: HTMLElement | null, needle: string, nth: number): Found {
  const reg = registry();
  if (!root) return { count: 0, at: 0 };

  const rs = spots(root, needle);
  if (rs.length === 0) {
    reg?.delete(ALL);
    reg?.delete(ONE);
    return { count: 0, at: 0 };
  }

  const at = ((nth % rs.length) + rs.length) % rs.length;
  const here = rs[at];
  if (reg) {
    // Celle du moment est **retirée** du lot : deux surlignages superposés se
    // mélangent, et on ne verrait plus laquelle on regarde.
    const rest = rs.filter((_, i) => i !== at);
    const all = highlight(rest);
    if (all) reg.set(ALL, all);
    else reg.delete(ALL);
    const one = highlight([here]);
    if (one) reg.set(ONE, one);
  }

  // Par l'élément qui la porte : un `Range` ne sait pas défiler, et son parent
  // est toujours à la même hauteur que lui.
  const host =
    here.startContainer.parentElement ?? (here.startContainer as HTMLElement | null);
  host?.scrollIntoView({ block: "nearest" });

  return { count: rs.length, at };
}

/** On referme : plus rien n'est peint. */
export function clearFind(): void {
  const reg = registry();
  reg?.delete(ALL);
  reg?.delete(ONE);
}
