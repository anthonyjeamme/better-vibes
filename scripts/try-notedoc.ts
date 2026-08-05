/**
 * Un aller-retour de note, sur les vraies fonctions.
 *
 * `node --experimental-strip-types scripts/try-notedoc.ts`
 *
 * Ce qu'on vérifie n'est pas que le markdown est joli : c'est qu'**ouvrir puis
 * enregistrer ne change rien**. Une note qui se réécrit toute seule à chaque
 * ouverture est une note dont on cesse de se servir, et la panne ne se voit
 * qu'au troisième jour, quand une image a disparu.
 *
 * **Et qu'on a reconnu quelque chose.** L'aller-retour seul ne prouve rien : un
 * analyseur qui ne reconnaît rien rend le texte tel quel, et le compare donc à
 * lui-même avec un succès parfait. C'est exactement ce qui est arrivé — une
 * classe de caractères mal écrite ne matchait aucun lien, les sept cas étaient
 * verts, et les images se rouvraient en markdown brut à l'écran.
 *
 * Chaque cas dit donc aussi **combien de références** il attend. Un test qui ne
 * peut pas échouer ne teste rien.
 */
import { formatDoc, parseDoc } from "../src/lib/notedoc.ts";

const SEP = String.fromCharCode(92);
const NL = String.fromCharCode(10);
const DIR = ["C:", "ws", ".better-vibes", "attachments"].join(SEP) + SEP;

/** Le markdown, et le nombre de références qu'il doit contenir. */
const cases: [name: string, md: string, refs: number][] = [
  ["vide", "", 0],
  ["texte seul", `Titre${NL}${NL}deux lignes`, 0],
  ["une image", `avant ![](${DIR}1-shot.png) après`, 1],
  [
    "une image et un fichier",
    `a ![](${DIR}1.png) b [notes.pdf](${DIR}notes.pdf) c`,
    2,
  ],
  [
    // Le piège que `formatDoc` évite en ne repassant jamais sur sa sortie :
    // sinon le chemin court s'enroberait à l'intérieur du long.
    "un chemin préfixe de l'autre",
    `![](${DIR}1.png) puis [1.png.bak](${DIR}1.png.bak)`,
    2,
  ],
  ["image en début et en fin", `![](${DIR}a.png)milieu![](${DIR}b.png)`, 2],
  [
    // Ce que le nom de fichier ne dira jamais : une tâche s'appelle
    // `20260803120001.md`, et c'est le titre qu'on doit relire.
    "une tâche, avec son titre",
    `voir [Rendre le navigateur utilisable](.better-vibes/tasks/20260803120001.md) demain`,
    1,
  ],
  // Un chemin Windows dans un lien : les antislashes n'ont rien de spécial pour
  // markdown, et c'est la forme que produit une capture collée ici.
  ["chemin Windows", `![](${DIR}1785842879144-image.png)`, 1],
];

let bad = 0;
for (const [name, md, refs] of cases) {
  const parts = parseDoc(md);
  const seen = parts.filter((p) => typeof p !== "string").length;
  const back = formatDoc(parts);

  const ok = back === md && seen === refs;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"}  ${name}`);
  if (seen !== refs) {
    console.log(`      références : ${seen} reconnue(s), ${refs} attendue(s)`);
  }
  if (back !== md) {
    console.log(`      attendu : ${JSON.stringify(md)}`);
    console.log(`      obtenu  : ${JSON.stringify(back)}`);
  }
}
console.log(bad === 0 ? `${NL}Tous les cas passent.` : `${NL}${bad} en échec.`);
process.exit(bad === 0 ? 0 : 1);
