/**
 * Le diff ligne à ligne, calculé chez nous.
 *
 * L'adaptateur nous donne l'avant et l'après d'un fragment — pas les signes.
 * Les reconstituer demande de savoir quelles lignes sont communes, et la seule
 * réponse honnête à ça est la plus longue sous-séquence commune : tout le reste
 * (comparer ligne n à ligne n) décale tout dès qu'une ligne est insérée.
 */

export type Op = " " | "-" | "+";
export interface Row {
  op: Op;
  text: string;
}

/**
 * Plafond de taille au-delà duquel on renonce à la sous-séquence commune.
 *
 * Le calcul est en O(n·m) : sur deux fragments de mille lignes, c'est un
 * million de cases posées pendant que l'agent écrit encore. Un fragment de
 * diff en fait dix ou vingt — au-delà, ce n'est plus un fragment, et un rendu
 * grossier vaut mieux qu'une interface qui saccade.
 */
const MAX = 400;

export function diffLines(oldText: string, newText: string): Row[] {
  const a = oldText ? oldText.split("\n") : [];
  const b = newText ? newText.split("\n") : [];

  if (!a.length) return b.map((text) => ({ op: "+" as Op, text }));
  if (!b.length) return a.map((text) => ({ op: "-" as Op, text }));
  if (a.length > MAX || b.length > MAX) {
    return [
      ...a.map((text) => ({ op: "-" as Op, text })),
      ...b.map((text) => ({ op: "+" as Op, text })),
    ];
  }

  // Longueur de la sous-séquence commune pour chaque couple de suffixes.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0)
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] =
        a[i] === b[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const rows: Row[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ op: " ", text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      rows.push({ op: "-", text: a[i++] });
    } else {
      rows.push({ op: "+", text: b[j++] });
    }
  }
  while (i < a.length) rows.push({ op: "-", text: a[i++] });
  while (j < b.length) rows.push({ op: "+", text: b[j++] });
  return rows;
}
