/**
 * Un patch unifié de Codex, relu en lignes pour l'affichage des modifications.
 *
 * `node --experimental-strip-types scripts/try-patch.ts`
 *
 * Ce qu'on vérifie : les en-têtes et les marques de bloc ne deviennent pas des
 * lignes du fichier, et chaque ligne garde son signe sans le garder dans son
 * texte.
 */
import { patchLines } from "../src/lib/linediff.ts";

const patch = [
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1,3 +1,3 @@",
  " un",
  "-deux",
  "+DEUX",
  " trois",
  "\\ No newline at end of file",
  "",
].join("\n");

const rows = patchLines(patch);
const want = [
  { op: " ", text: "un" },
  { op: "-", text: "deux" },
  { op: "+", text: "DEUX" },
  { op: " ", text: "trois" },
];

const same = JSON.stringify(rows) === JSON.stringify(want);
console.log(same ? "ok  le patch se relit ligne à ligne" : `ÉCHEC ${JSON.stringify(rows)}`);
if (!same) process.exit(1);
