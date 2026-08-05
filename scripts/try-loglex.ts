import { highlight, type Piece } from "../src/lib/loglex.ts";

/** Ce qu'on vérifie d'un morceau : son texte, et sa catégorie s'il en a une. */
const brief = (p: Piece) =>
  p.mark ? `${JSON.stringify(p.text)} ${p.mark}` : JSON.stringify(p.text);

const cases: [name: string, input: string, want: string[]][] = [
  [
    "une ligne ordinaire ne coûte rien",
    "Running beforeBuildCommand `pnpm build`",
    ['"Running beforeBuildCommand "', '"`pnpm build`" code'],
  ],
  [
    "la taille d'un paquet, telle que vite l'écrit",
    "dist/assets/index-CxXy7w3M.css  124.51 kB",
    ['"dist/assets/index-CxXy7w3M.css" path', '"  "', '"124.51 kB" num'],
  ],
  [
    // « Built » est bien un verdict, et le colorer est le bon comportement :
    // c'est l'attendu de ce cas qui était faux au premier jet.
    "un chemin Windows entier",
    "Built at: C:\\workspace\\better-vibes\\src-tauri\\target\\release\\better-vibes.exe",
    [
      '"Built" ok',
      '" at: "',
      '"C:\\\\workspace\\\\better-vibes\\\\src-tauri\\\\target\\\\release\\\\better-vibes.exe" path',
    ],
  ],
  [
    "le pointeur de cargo, ligne et colonne comprises",
    "--> src/shellpath.rs:106:8",
    ['"--> "', '"src/shellpath.rs:106:8" path'],
  ],
  [
    // La barre de tête fait partie du chemin : sans elle il n'est plus absolu.
    "un chemin absolu garde sa barre de début",
    "update /src/components/Notes.tsx",
    ['"update "', '"/src/components/Notes.tsx" path'],
  ],
  [
    "un avertissement, avec l'identifiant qu'il désigne",
    "warning: function `login_path` is never used",
    ['"warning" warn', '": function "', '"`login_path`" code', '" is never used"'],
  ],
  [
    "le français est traité comme l'anglais — c'est tout le sujet des bornes",
    "échec de la publication : erreur réseau",
    ['"échec" bad', '" de la publication : "', '"erreur" bad', '" réseau"'],
  ],
  [
    "un accent au milieu d'un mot n'en fait pas un verdict",
    "recherche en cours",
    ['"recherche en cours"'],
  ],
  [
    "la durée d'un build",
    "Finished `release` profile in 1m 05s",
    [
      '"Finished" ok',
      '" "',
      '"`release`" code',
      '" profile in "',
      '"1m" num',
      '" "',
      '"05s" num',
    ],
  ],
  [
    "une coche verte et une croix rouge",
    "✓ built in 1.25s  ✗ 2 failed",
    [
      '"✓" ok',
      '" "',
      '"built" ok',
      '" in "',
      '"1.25s" num',
      '"  "',
      '"✗" bad',
      '" 2 "',
      '"failed" bad',
    ],
  ],
  [
    "un pourcentage de perte",
    "perdus = 0 (perte 0%)",
    ['"perdus = 0 (perte "', '"0%" num', '")"'],
  ],
  [
    "and/or n'est pas un fichier — c'est pour ça que le motif exige une extension",
    "input/output and/or something",
    ['"input/output and/or something"'],
  ],
  [
    "un numéro de version n'est pas une taille",
    "Compiling better-vibes v0.4.4",
    ['"Compiling" ok', '" better-vibes v0.4.4"'],
  ],
];

let bad = 0;
for (const [name, input, want] of cases) {
  const got = highlight(input).map(brief);
  const ok = got.length === want.length && got.every((g, i) => g === want[i]);
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"} ${name}`);
  if (!ok) {
    console.log(`     attendu : ${JSON.stringify(want)}`);
    console.log(`     obtenu  : ${JSON.stringify(got)}`);
  }
}

console.log(`\n${cases.length - bad}/${cases.length}`);
if (bad > 0) process.exit(1);
