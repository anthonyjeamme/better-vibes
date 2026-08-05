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

/** Le markdown, le nombre de références et le nombre de gras qu'il contient. */
const cases: [name: string, md: string, refs: number, bolds: number][] = [
  ["vide", "", 0, 0],
  ["texte seul", `Titre${NL}${NL}deux lignes`, 0, 0],
  ["une image", `avant ![](${DIR}1-shot.png) après`, 1, 0],
  [
    "une image et un fichier",
    `a ![](${DIR}1.png) b [notes.pdf](${DIR}notes.pdf) c`,
    2,
    0,
  ],
  [
    // Le piège que `formatDoc` évite en ne repassant jamais sur sa sortie :
    // sinon le chemin court s'enroberait à l'intérieur du long.
    "un chemin préfixe de l'autre",
    `![](${DIR}1.png) puis [1.png.bak](${DIR}1.png.bak)`,
    2,
    0,
  ],
  ["image en début et en fin", `![](${DIR}a.png)milieu![](${DIR}b.png)`, 2, 0],
  [
    // Ce que le nom de fichier ne dira jamais : une tâche s'appelle
    // `20260803120001.md`, et c'est le titre qu'on doit relire.
    "une tâche, avec son titre",
    `voir [Rendre le navigateur utilisable](.better-vibes/tasks/20260803120001.md) demain`,
    1,
    0,
  ],
  // Un chemin Windows dans un lien : les antislashes n'ont rien de spécial pour
  // markdown, et c'est la forme que produit une capture collée ici.
  ["chemin Windows", `![](${DIR}1785842879144-image.png)`, 1, 0],

  /* Le gras. La moitié de ces cas ne demande pas qu'on le reconnaisse : elle
   * demande qu'on **ne le reconnaisse pas**. Une note de travail est pleine
   * d'étoiles qui ne veulent rien dire, et les transformer en mise en forme,
   * c'est réécrire le fichier de quelqu'un à son insu. */
  ["du gras", "un mot **important** ici", 0, 1],
  ["deux gras", "**a** et **b**", 0, 2],
  ["gras de plusieurs mots", "**deux mots** suivis", 0, 1],
  ["gras collé au texte", "avant**gras**après", 0, 1],
  ["gras et image", `**voir** ![](${DIR}a.png)`, 1, 1],
  // Les pièges. Tous rencontrés dans de vraies notes.
  // Deux puissances, pas une : avec une seule, il n'y a rien à fermer et
  // n'importe quel analyseur passe. Le piège n'existe qu'à partir de la paire.
  ["des puissances", "2 ** 8 et 3 ** 2", 0, 0],
  ["des étoiles isolées", "a ** b ** c", 0, 0],
  ["trois étoiles", "***", 0, 0],
  ["une étoile seule", "SELECT * FROM t", 0, 0],
  ["marque restée ouverte", "**jamais fermé", 0, 0],
  // Une marque ne traverse pas une ligne : sinon un `**` oublié en haut d'une
  // note mettrait tout le reste en gras à la réouverture.
  ["pas à travers les lignes", `**haut${NL}bas**`, 0, 0],
];

let bad = 0;
for (const [name, md, refs, bolds] of cases) {
  const parts = parseDoc(md);
  const seen = parts.filter((p) => typeof p === "object" && "path" in p).length;
  const strong = parts.filter((p) => typeof p === "object" && "bold" in p).length;
  const back = formatDoc(parts);

  const ok = back === md && seen === refs && strong === bolds;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"}  ${name}`);
  if (seen !== refs) {
    console.log(`      références : ${seen} reconnue(s), ${refs} attendue(s)`);
  }
  if (strong !== bolds) {
    console.log(`      gras : ${strong} reconnu(s), ${bolds} attendu(s)`);
  }
  if (back !== md) {
    console.log(`      attendu : ${JSON.stringify(md)}`);
    console.log(`      obtenu  : ${JSON.stringify(back)}`);
  }
}
console.log(bad === 0 ? `${NL}Tous les cas passent.` : `${NL}${bad} en échec.`);
process.exit(bad === 0 ? 0 : 1);
