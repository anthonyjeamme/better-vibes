/**
 * Les grilles qui peuvent élargir la fenêtre.
 *
 * `node scripts/check-tracks.mjs`
 *
 * **Le bogue qu'il ferme.** Une piste de grille en `1fr` se lit
 * `minmax(auto, 1fr)`, et ce `auto` veut dire « au moins la largeur de mon
 * contenu le plus large ». Ce minimum **l'emporte sur la largeur du conteneur** :
 * une seule URL insécable dans une barre de logs, un chemin Windows dans un
 * déroulé, et la grille entière devient plus large que la fenêtre. Tout ce
 * qu'elle porte est alors étiré à cette largeur-là, y compris ce qui n'a rien à
 * voir — c'est le « tout l'écran est poussé » qu'on a corrigé deux fois en
 * s'attaquant au coupable du jour plutôt qu'à la porte.
 *
 * Deux formes du même trou, et les deux sont ici :
 *
 * 1. une piste `1fr` non bornée, là où `minmax(0, 1fr)` était voulu ;
 * 2. une grille qui déclare ses **rangées** et pas ses colonnes — la colonne
 *    implicite est alors en `auto`, donc content-minimum. C'est celle qui nous
 *    a eus : la fenêtre disait `grid-template-rows: 1fr auto` et laissait sa
 *    colonne se débrouiller.
 *
 * Ce qu'on ne signale pas, et il fallait le décider pour que l'alerte reste
 * lisible : `minmax(<longueur>, …)`, borné par construction ; les colonnes
 * explicitement `auto`, où être à la taille du contenu est ce qu'on demande ; et
 * les grilles qui ne déclarent **aucune** piste — c'est le `place-items: center`
 * des petits boutons, qui n'a pas de mise en page à protéger. Une vingtaine de
 * signalements de cette sorte enterrerait les deux qui comptent.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = "src";

/** Tous les fichiers de style, à plat. */
function sheets(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sheets(path));
    else if (name.endsWith(".scss")) out.push(path);
  }
  return out;
}

/** `minmax(<longueur>, …)` retiré : ce qui reste est ce qui n'est pas borné. */
const BOUNDED = /minmax\(\s*(?!auto|min-content|max-content)[^()]*\)/g;

/**
 * L'accolade fermante du bloc ouvert à `from`.
 *
 * Compté plutôt que deviné : les modules imbriquent, et une recherche du
 * prochain `}` tomberait sur celui d'un sélecteur enfant.
 */
function blockEnd(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

/** Le numéro de ligne d'un décalage, pour que le message soit cliquable. */
const lineAt = (text, at) => text.slice(0, at).split("\n").length;

const bad = [];
for (const path of sheets(ROOT)) {
  const text = readFileSync(path, "utf8");

  for (const m of text.matchAll(/grid-template-columns\s*:\s*([^;{}]+)/g)) {
    if (m[1].replace(BOUNDED, "").includes("1fr")) {
      bad.push([path, lineAt(text, m.index), `piste 1fr non bornée : ${m[1].trim()}`]);
    }
  }

  for (const m of text.matchAll(/display\s*:\s*grid/g)) {
    // Le bloc est celui dont l'accolade ouvrante précède la déclaration.
    const open = text.lastIndexOf("{", m.index);
    if (open === -1) continue;
    const body = text.slice(open, blockEnd(text, open));
    // Poser ses rangées, c'est faire une mise en page. Ne rien poser du tout,
    // c'est centrer quelque chose — et ça ne regarde que soi.
    const lays = body.includes("grid-template-rows") || body.includes("grid-template-areas");
    if (lays && !body.includes("grid-template-columns")) {
      bad.push([
        path,
        lineAt(text, m.index),
        "rangées déclarées, colonnes non : la colonne implicite est en auto",
      ]);
    }
  }
}

for (const [path, line, why] of bad) console.log(`${path}:${line}  ${why}`);
console.log(bad.length === 0 ? "pistes ok" : `\n${bad.length} piste(s) à borner.`);
process.exit(bad.length === 0 ? 0 : 1);
