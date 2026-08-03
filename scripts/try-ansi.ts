import { parseAnsi, type Span } from "../src/lib/ansi.ts";

const E = "";

/** Ce qu'on vérifie d'un tronçon : son texte et ce qui le distingue. */
const brief = (s: Span) =>
  [
    JSON.stringify(s.text),
    s.fg && `fg=${s.fg}`,
    s.bg && `bg=${s.bg}`,
    s.bold && "gras",
    s.dim && "atténué",
    s.italic && "italique",
    s.underline && "souligné",
  ]
    .filter(Boolean)
    .join(" ");

const cases: [name: string, input: string, want: string[]][] = [
  [
    "NestJS, la ligne de la capture",
    `${E}[32m[Nest] 17456  - ${E}[39m03/08/2026 ${E}[32m     LOG${E}[39m ${E}[38;5;3m[RouterExplorer] ${E}[39m${E}[32mMapped {/health, GET}${E}[39m`,
    [
      `"[Nest] 17456  - " fg=green`,
      `"03/08/2026 "`,
      `"     LOG" fg=green`,
      `" "`,
      `"[RouterExplorer] " fg=yellow`,
      `"Mapped {/health, GET}" fg=green`,
    ],
  ],
  ["rien à colorer", "démarrage sur le port 3000", [`"démarrage sur le port 3000"`]],
  ["gras et rouge d'un coup", `${E}[1;31mERREUR${E}[0m suite`, [`"ERREUR" fg=red gras`, `" suite"`]],
  ["couleur vive", `${E}[91mattention${E}[39m`, [`"attention" fg=brightRed`]],
  ["fond", `${E}[44mbleu${E}[49m`, [`"bleu" bg=blue`]],
  [
    "palette de 256 hors des seize premières",
    `${E}[38;5;208morange${E}[0m`,
    [`"orange" fg=#ff8700`],
  ],
  ["gris de la rampe", `${E}[38;5;244mgris${E}[0m`, [`"gris" fg=#808080`]],
  ["vraie couleur", `${E}[38;2;10;20;30mexact${E}[0m`, [`"exact" fg=#0a141e`]],
  [
    "les paramètres d'une couleur étendue ne sont pas relus",
    // Sans le saut, le `5` passerait pour « clignotant » et le `3` pour italique.
    `${E}[38;5;3mjaune${E}[0m`,
    [`"jaune" fg=yellow`],
  ],
  ["remise à zéro sans paramètre", `${E}[31mrouge${E}[maprès`, [`"rouge" fg=red`, `"après"`]],
  ["le style traverse un déplacement de curseur", `${E}[32ma${E}[2Kb${E}[0m`, [`"ab" fg=green`]],
  ["souligné puis annulé", `${E}[4mici${E}[24mplus`, [`"ici" souligné`, `"plus"`]],
  ["lien cliquable", `voir ${E}]8;;http://x${E}\\ici${E}]8;;${E}\\ !`, [`"voir ici !"`]],
  ["titre de fenêtre", `${E}]0;titresuite`, [`"suite"`]],
  ["ESC isolé en fin", `tronqué${E}`, [`"tronqué"`]],
  ["accents intacts", "démarré · prêt — 3 clés", [`"démarré · prêt — 3 clés"`]],
  ["ligne vide", "", []],
  ["que des codes", `${E}[0m${E}[32m${E}[39m`, []],
];

let bad = 0;
for (const [name, input, want] of cases) {
  const got = parseAnsi(input).map(brief);
  const ok = got.length === want.length && got.every((g, i) => g === want[i]);
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAUX"} ${name}`);
  if (!ok) {
    console.log(`     attendu ${JSON.stringify(want)}`);
    console.log(`     obtenu  ${JSON.stringify(got)}`);
  }
}

// Rien de ce qui est écrit ne doit disparaître : recoller les tronçons doit
// rendre exactement la ligne débarrassée de ses séquences.
for (const [name, input] of cases) {
  const back = parseAnsi(input)
    .map((s) => s.text)
    .join("");
  if (back.includes("")) {
    bad++;
    console.log(`FAUX ${name} — un échappement a survécu`);
  }
}

console.log(`\n${bad === 0 ? "tout passe" : `${bad} cas en échec`}`);
process.exit(bad === 0 ? 0 : 1);
