/**
 * The line-by-line diff, computed here.
 *
 * The adapter gives us the before and the after of a fragment — not the signs.
 * Rebuilding them means knowing which lines are common, and the only honest
 * answer to that is the longest common subsequence: everything else (comparing
 * line n with line n) shifts the whole thing the moment a line is inserted.
 */

export type Op = " " | "-" | "+";
export interface Row {
  op: Op;
  text: string;
}

/**
 * Size ceiling beyond which we give up on the common subsequence.
 *
 * The computation is O(n×m): on two thousand-line fragments that's a million
 * cells laid out while the agent is still writing. A diff fragment holds ten
 * or twenty — past that it isn't a fragment any more, and a coarse rendering
 * beats an interface that stutters.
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

  // Length of the common subsequence for each pair of suffixes.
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

/**
 * Les lignes d'un patch unifié, telles quelles.
 *
 * Certains fournisseurs (Codex) ne donnent d'une modification que son patch,
 * pas l'avant et l'après : on ne recalcule rien, on lit. Les en-têtes (`---`,
 * `+++`) et les marques de bloc (`@@`) ne sont pas des lignes du fichier.
 */
export function patchLines(patch: string): Row[] {
  const rows: Row[] = [];
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@")) continue;
    if (line.startsWith("\\")) continue; // « \ No newline at end of file »
    const op = line[0];
    if (op === "+" || op === "-") rows.push({ op, text: line.slice(1) });
    else rows.push({ op: " ", text: line.startsWith(" ") ? line.slice(1) : line });
  }
  return rows;
}
