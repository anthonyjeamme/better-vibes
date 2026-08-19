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
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COMMAND_PRIORITY_LOW,
  KEY_DOWN_COMMAND,
  type RootNode,
} from "lexical";
import {
  $dropLine,
  $dupLines,
  $flatten,
  $lineText,
  $moveLines,
  lineKeys,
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
/*
 * === Le raccourci, tel que le champ l'appelle ===
 *
 * Tout ce qui précède éprouve les primitives, et elles étaient justes. Ce qui
 * ne l'était pas, c'est **l'assemblage** : `lineKeys` s'exécute à l'intérieur
 * d'un écouteur de commande, donc à l'intérieur d'une mise à jour Lexical, où
 * `editor.update()` ne s'exécute pas — il s'empile pour plus tard
 * (`LexicalUpdates.ts`, `updateEditor` : « if (editor._updating) »). Une
 * fonction qui écrivait dans une variable depuis cette mise à jour, puis la
 * relisait juste après, la relisait toujours vide.
 *
 * On passe donc par `dispatchCommand`, et pas par un appel direct : c'est le
 * chemin du vrai champ, et c'est le seul qui reproduit la mise à jour
 * englobante. Un test qui aurait appelé `lineKeys` à nu serait passé au vert
 * sur le code cassé.
 */
console.log(`${NL}=== le raccourci, par le chemin du champ ===`);

/** Le presse-papiers, qui n'existe pas dans Node. On note ce qu'on y écrit. */
function stubClipboard(): { written: string[] } {
  const written: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        writeText: (t: string) => {
          written.push(t);
          return Promise.resolve();
        },
      },
    },
    configurable: true,
    writable: true,
  });
  return { written };
}

/**
 * Une frappe, réduite à ce que `lineKeys` lui demande.
 *
 * `code` ne nous sert à rien et n'est là que pour Lexical : quand on rend la
 * touche, son propre gestionnaire la reprend et lit `event.code` pour
 * reconnaître les raccourcis à chiffre. Absent, il lève — et le banc échouerait
 * sur le cas où tout va bien.
 */
const keyOf = (key: string, mods: Partial<KeyboardEvent> = {}) =>
  ({
    key,
    code: "",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: () => {},
    ...mods,
  }) as KeyboardEvent;

/**
 * Monte un document, y pose le curseur ou une sélection, et envoie la touche
 * **par la commande** — comme le fait le champ.
 */
async function press(
  build: Build,
  at: number,
  key: KeyboardEvent,
  select: "caret" | "range"
): Promise<{ lines: string[]; written: string[]; taken: boolean }> {
  const clip = stubClipboard();
  const editor = createEditor({ onError: (e: Error) => { throw e; } });

  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      build(root);
      $flatten(root);
      const line = root.getChildren()[at];
      if (!line || !("selectStart" in line)) return;
      if (select === "caret") {
        (line as unknown as { selectStart: () => void }).selectStart();
        return;
      }
      // Une vraie sélection non vide : deux caractères de la ligne visée.
      const kid = (line as unknown as { getFirstChild: () => unknown }).getFirstChild();
      if ($isTextNode(kid as never)) {
        (kid as unknown as { select: (a: number, b: number) => void }).select(0, 2);
      }
    },
    { discrete: true }
  );

  let taken = false;
  const off = editor.registerCommand(
    KEY_DOWN_COMMAND,
    (e: KeyboardEvent) => {
      if (!lineKeys(editor, e)) return false;
      e.preventDefault();
      taken = true;
      return true;
    },
    COMMAND_PRIORITY_LOW
  );
  editor.dispatchCommand(KEY_DOWN_COMMAND, key);
  off();

  // Le retrait attend l'écriture dans le presse-papiers : on laisse passer les
  // microtâches avant de regarder le document.
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));

  let lines: string[] = [];
  editor.getEditorState().read(() => {
    lines = readLines($getRoot());
  });
  return { lines, written: clip.written, taken };
}

const CTRL_X = keyOf("x", { ctrlKey: true });

type KeyCase = {
  name: string;
  at: number;
  key: KeyboardEvent;
  select: "caret" | "range";
  lines: string[];
  written: string[];
  taken: boolean;
};

const keyCases: KeyCase[] = [
  {
    name: "Ctrl+X sans sélection coupe la ligne",
    at: 1,
    key: CTRL_X,
    select: "caret",
    lines: ["un", "trois", "quatre"],
    written: [`deux${NL}`],
    taken: true,
  },
  {
    name: "Ctrl+X sur la dernière ligne",
    at: 3,
    key: CTRL_X,
    select: "caret",
    lines: ["un", "deux", "trois"],
    written: [`quatre${NL}`],
    taken: true,
  },
  {
    // Le couper ordinaire appartient au navigateur : on ne le prend pas, on
    // n'écrit rien, et le document ne bouge pas de notre fait.
    name: "Ctrl+X avec une sélection ne prend rien",
    at: 1,
    key: CTRL_X,
    select: "range",
    lines: START,
    written: [],
    taken: false,
  },
  {
    name: "Ctrl+Maj+X n'est pas à nous",
    at: 1,
    key: keyOf("x", { ctrlKey: true, shiftKey: true }),
    select: "caret",
    lines: START,
    written: [],
    taken: false,
  },
  {
    name: "Alt+Flèche haut remonte la ligne",
    at: 2,
    key: keyOf("ArrowUp", { altKey: true }),
    select: "caret",
    lines: ["un", "trois", "deux", "quatre"],
    written: [],
    taken: true,
  },
];

/**
 * Couper la **seule** ligne d'une note.
 *
 * À part, parce que le document de départ n'est pas le même — et à tester,
 * parce que c'est le cas qui coûte l'écran : Lexical refuse de restaurer un
 * état dont la racine n'a aucun enfant, et une note vidée puis rouverte
 * emporterait la fenêtre. Il doit rester une ligne, vide.
 */
const solo = await press(asParagraphs(["seule"]), 0, CTRL_X, "caret");
{
  const ok =
    JSON.stringify(solo.lines) === JSON.stringify([""]) &&
    JSON.stringify(solo.written) === JSON.stringify([`seule${NL}`]) &&
    solo.taken;
  if (!ok) bad++;
  console.log(
    `${ok ? "ok  " : "RATÉ"}  seule ligne — Ctrl+X laisse une ligne vide`
  );
  if (!ok) {
    console.log(`      lignes obtenues : ${JSON.stringify(solo.lines)}`);
    console.log(`      presse-papiers  : ${JSON.stringify(solo.written)}`);
    console.log(`      touche prise    : ${solo.taken}`);
  }
}

for (const [shapeName, shape] of shapes) {
  for (const c of keyCases) {
    const got = await press(shape(START), c.at, c.key, c.select);
    const ok =
      JSON.stringify(got.lines) === JSON.stringify(c.lines) &&
      JSON.stringify(got.written) === JSON.stringify(c.written) &&
      got.taken === c.taken;
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "RATÉ"}  ${shapeName} — ${c.name}`);
    if (!ok) {
      console.log(`      lignes attendues : ${JSON.stringify(c.lines)}`);
      console.log(`      lignes obtenues  : ${JSON.stringify(got.lines)}`);
      console.log(`      presse-papiers   : ${JSON.stringify(got.written)} (${JSON.stringify(c.written)} attendu)`);
      console.log(`      touche prise     : ${got.taken} (${c.taken} attendu)`);
    }
  }
}

/*
 * === L'indentation ===
 *
 * Ce qu'on vérifie ici est d'abord que **la touche est prise**. Tab non prise,
 * c'est le navigateur qui l'attrape et le curseur qui quitte la note au milieu
 * d'une phrase : le cas où le raccourci ne fait rien de visible — désindenter
 * une ligne déjà au bord — est donc un cas à part entière, et il doit répondre
 * « prise » quand même.
 *
 * Le reste tient au décalage lui-même : les lignes vides restent vides, et la
 * sélection suit ce qu'on pousse sous elle. Ce dernier point ne se voit pas sur
 * le texte, on lit donc aussi le rang du point de sélection après coup.
 */
console.log(`${NL}=== l'indentation ===`);

const TAB = keyOf("Tab");
const BACKTAB = keyOf("Tab", { shiftKey: true });

/**
 * Monte un document, y pose un curseur ou une sélection **de ligne à ligne**,
 * et envoie une suite de touches par la commande.
 *
 * La sélection est posée sur des points de texte, pas d'élément : c'est ce que
 * rend un vrai glissement à la souris, et c'est la seule forme où le recalage du
 * curseur se voit.
 */
async function indent(
  build: Build,
  from: number,
  to: number | "curseur",
  keys: KeyboardEvent[]
): Promise<{ lines: string[]; taken: number; focus: number }> {
  const editor = createEditor({ onError: (e: Error) => { throw e; } });

  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      build(root);
      $flatten(root);
      const kids = root.getChildren();
      const a = kids[from];
      if (!a) return;
      if (to === "curseur") {
        (a as unknown as { selectStart: () => void }).selectStart();
        return;
      }
      const b = kids[to];
      const head = (a as unknown as { getFirstChild: () => unknown }).getFirstChild();
      const tail = (b as unknown as { getLastChild: () => unknown }).getLastChild();
      if (!$isTextNode(head as never) || !$isTextNode(tail as never)) return;
      const sel = $createRangeSelection();
      sel.anchor.set((head as never as { getKey: () => string }).getKey(), 0, "text");
      sel.focus.set(
        (tail as never as { getKey: () => string }).getKey(),
        (tail as never as { getTextContentSize: () => number }).getTextContentSize(),
        "text"
      );
      $setSelection(sel);
    },
    { discrete: true }
  );

  let taken = 0;
  const off = editor.registerCommand(
    KEY_DOWN_COMMAND,
    (e: KeyboardEvent) => {
      if (!lineKeys(editor, e)) return false;
      e.preventDefault();
      taken++;
      return true;
    },
    COMMAND_PRIORITY_LOW
  );
  for (const key of keys) editor.dispatchCommand(KEY_DOWN_COMMAND, key);
  off();

  // Une mise à jour partie d'une commande n'est pas validée sur place : elle
  // l'est à la microtâche suivante. Lire tout de suite, c'est relire le
  // document d'avant — et voir passer au vert un raccourci qui n'écrit rien.
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));

  let lines: string[] = [];
  let focus = -1;
  editor.getEditorState().read(() => {
    lines = readLines($getRoot());
    const sel = $getSelection();
    if ($isRangeSelection(sel)) focus = sel.focus.offset;
  });
  return { lines, taken, focus };
}

type TabCase = {
  name: string;
  start: string[];
  from: number;
  to: number | "curseur";
  keys: KeyboardEvent[];
  lines: string[];
  taken: number;
  /** Le rang du point de sélection après coup, quand il est en jeu. */
  focus?: number;
};

const tabCases: TabCase[] = [
  {
    name: "Tab au curseur insère deux espaces",
    start: START,
    from: 1,
    to: "curseur",
    keys: [TAB],
    lines: ["un", "  deux", "trois", "quatre"],
    taken: 1,
    focus: 2,
  },
  {
    name: "Tab décale les lignes sélectionnées",
    start: START,
    from: 0,
    to: 2,
    keys: [TAB],
    lines: ["  un", "  deux", "  trois", "quatre"],
    taken: 1,
    // « trois » plus deux espaces : la sélection a suivi, elle tient toujours
    // la ligne jusqu'au bout.
    focus: 7,
  },
  {
    name: "deux Tab décalent de deux crans",
    start: START,
    from: 0,
    to: 2,
    keys: [TAB, TAB],
    lines: ["    un", "    deux", "    trois", "quatre"],
    taken: 2,
    focus: 9,
  },
  {
    name: "Maj+Tab revient d'un cran",
    start: START,
    from: 0,
    to: 2,
    keys: [TAB, TAB, BACKTAB],
    lines: ["  un", "  deux", "  trois", "quatre"],
    taken: 3,
    focus: 7,
  },
  {
    // Rien à retirer, et pourtant la touche est à nous : la rendre, c'est
    // rendre le focus au champ suivant.
    name: "Maj+Tab au bord ne bouge rien mais prend la touche",
    start: START,
    from: 0,
    to: 2,
    keys: [BACKTAB],
    lines: START,
    taken: 1,
  },
  {
    // Une vraie tabulation vaut un cran entier, un espace seul aussi : on
    // revient au bord dans les deux cas.
    name: "Maj+Tab avale une tabulation comme un espace isolé",
    start: ["\tun", " deux", "    trois", "quatre"],
    from: 0,
    to: 2,
    keys: [BACKTAB],
    lines: ["un", "deux", "  trois", "quatre"],
    taken: 1,
  },
  {
    // Deux espaces seuls en fin de ligne sont un retour forcé en markdown :
    // une ligne vide qu'on indente écrirait dans le fichier une balise que
    // personne n'a tapée.
    name: "une ligne vide prise dans la sélection reste vide",
    start: ["un", "", "trois"],
    from: 0,
    to: 2,
    keys: [TAB],
    lines: ["  un", "", "  trois"],
    taken: 1,
  },
  {
    name: "Ctrl+Tab n'est pas à nous",
    start: START,
    from: 1,
    to: "curseur",
    keys: [keyOf("Tab", { ctrlKey: true })],
    lines: START,
    taken: 0,
  },
];

for (const [shapeName, shape] of shapes) {
  for (const c of tabCases) {
    const got = await indent(shape(c.start), c.from, c.to, c.keys);
    const ok =
      JSON.stringify(got.lines) === JSON.stringify(c.lines) &&
      got.taken === c.taken &&
      (c.focus === undefined || got.focus === c.focus);
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "RATÉ"}  ${shapeName} — ${c.name}`);
    if (!ok) {
      console.log(`      lignes attendues : ${JSON.stringify(c.lines)}`);
      console.log(`      lignes obtenues  : ${JSON.stringify(got.lines)}`);
      console.log(`      touches prises   : ${got.taken} (${c.taken} attendu)`);
      if (c.focus !== undefined) {
        console.log(`      point de fin     : ${got.focus} (${c.focus} attendu)`);
      }
    }
  }
}

console.log(bad === 0 ? `${NL}Tous les cas passent.` : `${NL}${bad} en échec.`);
process.exit(bad === 0 ? 0 : 1);
