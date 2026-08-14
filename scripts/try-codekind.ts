import { codeKind } from "../src/lib/codekind.ts";

/**
 * Ce qu'un morceau de code entre guillemets obliques a le droit d'être.
 *
 * Le banc porte surtout sur ce qui **ne** doit **pas** être teinté : la
 * reconnaissance est une liste d'extensions précisément parce que
 * `console.log` et `serveur.log` s'écrivent pareil, et une liste se raccourcit
 * un jour d'inattention. Les cas négatifs ci-dessous sont ce raccourci qui
 * échoue bruyamment.
 */
const cases: [string, string | null][] = [
  // Des fichiers.
  ["src/lib/docpath.ts", "file"],
  ["resolveProperties.helper.ts:240", "file"],
  ["resolve_particle.rs:408", "file"],
  ["website/src/core/_utils/textDecoration.utils.ts", "file"],
  ["README.md", "file"],
  ["Cargo.toml", "file"],
  ["capture.PNG", "file"],
  ["src/main.rs:12:5", "file"],
  ["C:\\workspace\\better-vibes\\src\\App.tsx", "file"],

  // Des appels.
  ["getUnderlineRule()", "call"],
  ["Object.keys()", "call"],
  ["service_start()", "call"],

  // Et tout le reste, qui reste gris.
  ["console.log", null],
  ["props.map", null],
  ["process.env", null],
  ["properties.textDecoration", null],
  ["textDecoration", null],
  ["{{}}", null],
  ["0.88em", null],
  ["npm run build", null],
  ["https://exemple.fr/photo.png", null],
  ["v0.4.29", null],
  // Un identifiant de tâche est traité avant d'arriver ici, mais s'il y
  // arrivait il ne serait ni un fichier ni un appel.
  ["20260801161000", null],
  ["", null],
];

let bad = 0;
for (const [input, want] of cases) {
  const got = codeKind(input);
  const ok = got === want;
  if (!ok) bad++;
  console.log(
    `${ok ? "ok  " : "RATÉ"} ${JSON.stringify(input)} → ${got}${ok ? "" : ` (attendu ${want})`}`,
  );
}

console.log(`\n${cases.length - bad}/${cases.length}`);
if (bad > 0) process.exit(1);
