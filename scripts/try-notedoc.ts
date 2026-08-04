/**
 * Un aller-retour de note, sur les vraies fonctions.
 *
 * `pnpm vite-node scripts/try-notedoc.ts` — le même usage que `try-refs.ts`.
 *
 * Ce qu'on vérifie n'est pas que le markdown est joli : c'est qu'**ouvrir puis
 * enregistrer ne change rien**. Une note qui se réécrit toute seule à chaque
 * ouverture est une note dont on cesse de se servir, et la panne ne se voit
 * qu'au troisième jour, quand une image a disparu.
 */
import { formatDoc, parseDoc } from "../src/lib/notedoc.ts";

const SEP = String.fromCharCode(92);
const DIR = ["C:", "ws", ".better-vibes", "attachments"].join(SEP) + SEP;


const cases: [string, string][] = [
  ["vide", ""],
  ["texte seul", `Titre${"\n"}${"\n"}deux lignes`],
  ["une image", `avant ![](${DIR}1-shot.png) après`],
  [
    "une image et un fichier",
    `a ![](${DIR}1.png) b [notes.pdf](${DIR}notes.pdf) c`,
  ],
  [
    // Le piège que `formatDoc` traite en triant par longueur : sans ça le
    // chemin court s'enroberait à l'intérieur du long.
    "un chemin préfixe de l'autre",
    `![](${DIR}1.png) puis [1.png.bak](${DIR}1.png.bak)`,
  ],
  ["image en début et en fin", `![](${DIR}a.png)milieu![](${DIR}b.png)`],
  [
    // Ce que le nom de fichier ne dira jamais : une tâche s'appelle
    // `20260803120001.md`, et c'est le titre qu'on doit relire.
    "une tâche, avec son titre",
    `voir [Rendre le navigateur utilisable](.better-vibes/tasks/20260803120001.md) demain`,
  ],
];

let bad = 0;
for (const [name, md] of cases) {
  const back = formatDoc(parseDoc(md));
  const ok = back === md;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"}  ${name}`);
  if (!ok) {
    console.log(`      attendu : ${JSON.stringify(md)}`);
    console.log(`      obtenu  : ${JSON.stringify(back)}`);
  }
}
console.log(bad === 0 ? "\nTous les allers-retours sont fidèles." : `\n${bad} en échec.`);
