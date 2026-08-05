/**
 * Les raccourcis de ligne, sur un vrai document Lexical.
 *
 * `node --experimental-strip-types scripts/try-lines.ts`
 *
 * Ce qu'on vérifie tient en une phrase : **rien ne se perd**. Déplacer une
 * ligne ou en couper une passe par une remise à plat du document — les sauts de
 * ligne deviennent des paragraphes — et c'est exactement le genre d'opération
 * qui laisse un mot en route sans que ça se voie avant le lendemain.
 *
 * Les trois formes sont testées, parce que les trois existent pour de bon : les
 * paragraphes viennent d'une note rouverte depuis le disque, les sauts de ligne
 * viennent d'Entrée dans le champ, et le mélange vient d'un collage au milieu
 * de l'un ou de l'autre.
 *
 * Chaque cas dit **combien de lignes** il attend en plus du texte : sans ça, une
 * mise à plat qui ne mettrait rien à plat rendrait le document tel quel et
 * passerait tous les cas.
 */
import {
  createEditor,
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  type RootNode,
} from "lexical";
import {
  $dropLine,
  $dupLines,
  $flatten,
  $lineText,
  $moveLines,
} from "../src/components/composer/lines.ts";

const NL = String.fromCharCode(10);

/** Un document décrit ligne à ligne, et la façon dont on l'assemble. */
type Build = (root: RootNode) => void;

/** Une note rouverte : un paragraphe par ligne. */
const asParagraphs =
  (lines: string[]): Build =>
  (root) => {
    for (const line of lines) {
      const p = $createParagraphNode();
      if (line) p.append($createTextNode(line));
      root.append(p);
    }
  };

/** Une note qu'on vient de taper : un paragraphe, des sauts dedans. */
const asBreaks =
  (lines: string[]): Build =>
  (root) => {
    const p = $createParagraphNode();
    lines.forEach((line, i) => {
      if (i > 0) p.append($createLineBreakNode());
      if (line) p.append($createTextNode(line));
    });
    root.append(p);
  };

/** Les deux à la fois : un collage tombé au milieu. */
const asMixed =
  (lines: string[]): Build =>
  (root) => {
    const cut = Math.ceil(lines.length / 2);
    asParagraphs(lines.slice(0, cut))(root);
    asBreaks(lines.slice(cut))(root);
  };

const shapes: [name: string, build: (lines: string[]) => Build][] = [
  ["paragraphes", asParagraphs],
  ["sauts de ligne", asBreaks],
  ["mélange", asMixed],
];

/** Le document, ligne à ligne, tel qu'on le lit à l'écran. */
function readLines(root: RootNode): string[] {
  return root.getChildren().map((c) => c.getTextContent());
}

/**
 * Monte un document, y pose le curseur sur une ligne, et joue une opération.
 *
 * Le curseur est posé **après** la remise à plat qu'aucune opération n'a encore
 * faite : on le place donc à la main sur la ligne visée, comme un clic le
 * ferait, en s'appuyant sur le fait qu'à l'aplat près le rang d'une ligne est
 * son rang.
 */
function run(
  build: Build,
  at: number,
  act: () => void
): { lines: string[]; cut: string | null } {
  const editor = createEditor({ onError: (e: Error) => { throw e; } });
  let out: string[] = [];
  let cut: string | null = null;

  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      build(root);
      // Le rang de la ligne n'est le rang d'un enfant de la racine qu'une fois
      // le document à plat : on met à plat, puis on vise.
      $flatten(root);
      const line = root.getChildren()[at];
      if (line && "selectStart" in line) {
        (line as unknown as { selectStart: () => void }).selectStart();
      }
    },
    { discrete: true }
  );

  editor.update(
    () => {
      cut = $lineText();
      act();
    },
    { discrete: true }
  );

  editor.getEditorState().read(() => {
    out = readLines($getRoot());
  });
  return { lines: out, cut };
}

const START = ["un", "deux", "trois", "quatre"];

/** Nom, ligne visée, opération, lignes attendues. */
const cases: [name: string, at: number, act: () => void, want: string[]][] = [
  ["remonter la 3e", 2, () => $moveLines(-1), ["un", "trois", "deux", "quatre"]],
  ["descendre la 2e", 1, () => $moveLines(1), ["un", "trois", "deux", "quatre"]],
  // Au bord, rien ne bouge — et surtout rien ne disparaît.
  ["remonter la 1re", 0, () => $moveLines(-1), START],
  ["descendre la dernière", 3, () => $moveLines(1), START],
  ["couper la 2e", 1, () => $dropLine(), ["un", "trois", "quatre"]],
  ["couper la dernière", 3, () => $dropLine(), ["un", "deux", "trois"]],
  // La copie passe par la sérialisation : si elle rendait un jumeau de clé
  // plutôt qu'un nouveau nœud, la ligne serait déplacée, pas dupliquée — et le
  // compte de lignes le dirait aussitôt.
  [
    "dupliquer la 2e en dessous",
    1,
    () => $dupLines(1),
    ["un", "deux", "deux", "trois", "quatre"],
  ],
  [
    "dupliquer la 2e au-dessus",
    1,
    () => $dupLines(-1),
    ["un", "deux", "deux", "trois", "quatre"],
  ],
  [
    "dupliquer la dernière",
    3,
    () => $dupLines(1),
    ["un", "deux", "trois", "quatre", "quatre"],
  ],
];

let bad = 0;
for (const [name, shape] of shapes) {
  for (const [what, at, act, want] of cases) {
    const { lines, cut } = run(shape(START), at, act);
    // Comparées ligne à ligne, jamais recollées : c'est le **découpage** qui est
    // en jeu. Une mise à plat qui ne mettrait rien à plat laisserait un seul
    // paragraphe dont le texte serait pourtant le bon.
    const ok =
      JSON.stringify(lines) === JSON.stringify(want) && cut === START[at];
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "RATÉ"}  ${name} — ${what}`);
    if (!ok) {
      console.log(`      attendu : ${JSON.stringify(want)}`);
      console.log(`      obtenu  : ${JSON.stringify(lines)}`);
      console.log(`      coupé   : ${JSON.stringify(cut)} (${JSON.stringify(START[at])} attendu)`);
    }
  }
}
console.log(bad === 0 ? `${NL}Tous les cas passent.` : `${NL}${bad} en échec.`);
process.exit(bad === 0 ? 0 : 1);
