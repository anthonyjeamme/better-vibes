/**
 * La disposition de la grille : combien de colonnes pour combien de fils.
 *
 * `node --experimental-strip-types scripts/try-gridlayout.ts`
 */
import { gridLayout } from "../src/lib/gridLayout.ts";

let bad = 0;
const check = (n: number, w: number, cols: number, label: string) => {
  const got = gridLayout(n, w);
  const ok = got.cols === cols;
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "KO "} ${label} — ${n} fils, ${w}px → ${got.cols} col. de ${got.card}px${ok ? "" : ` (attendu ${cols})`}`);
};

// Fenêtre large : la règle seule.
check(1, 1200, 1, "une carte seule");
check(2, 1200, 2, "deux côte à côte");
check(3, 1200, 3, "trois sur une rangée");
check(4, 1200, 2, "quatre en 2×2");
check(5, 1200, 3, "cinq : 3 + 2");
check(6, 1200, 3, "six en 3×2");
check(9, 1200, 3, "neuf en 3×3");
check(10, 1200, 4, "dix : quatre colonnes");
// Fenêtre étroite : la largeur a le dernier mot.
check(3, 600, 2, "trois, fenêtre étroite");
check(9, 520, 2, "neuf, fenêtre étroite");
check(4, 200, 1, "fenêtre minuscule");

// La carte seule est plafonnée, et aucune ne dépasse la largeur.
const one = gridLayout(1, 1600);
if (one.card !== 520) { bad++; console.log(`KO carte seule plafonnée : ${one.card}`); }
const tiny = gridLayout(2, 200);
if (tiny.card > 200) { bad++; console.log(`KO carte plus large que la fenêtre : ${tiny.card}`); }
for (let n = 1; n <= 20; n++) for (let w = 200; w <= 2400; w += 50) {
  const { cols, card } = gridLayout(n, w);
  if (w >= 240 && cols * card + (cols - 1) * 14 > w) { bad++; console.log(`KO débordement ${n} fils ${w}px`); }
}

if (bad) { console.log(`${bad} échec(s)`); process.exit(1); }
console.log("disposition : tout passe");
