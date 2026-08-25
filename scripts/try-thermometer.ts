/**
 * Les trois chiffres du thermomètre.
 *
 * `node --experimental-strip-types scripts/try-thermometer.ts`
 *
 * **Ce qu'on vérifie : un chiffre absent se dit absent.** Un thermomètre qui
 * rend `0` là où il n'a rien à mesurer est pire qu'un thermomètre muet — zéro
 * dollar par tâche se lit comme une excellente nouvelle, et c'est en réalité
 * « aucune tâche close ». Les cas nuls sont donc la moitié du banc.
 *
 * L'autre moitié est le quantile : il se prend sur les fils qui ont produit
 * quelque chose, jamais sur les onglets ouverts pour rien.
 */
import { thermometer } from "../src/lib/thermometer.ts";

const NL = "\n";
let bad = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const closed = (n: number) => Array.from({ length: n }, () => ({ state: "terminee" }));

/* --- coût par tâche */

{
  const r = thermometer([], 100, closed(4));
  check("le coût se divise par les tâches closes", r.perTask === 25, `perTask=${r.perTask}`);
}

{
  const r = thermometer([], 100, [{ state: "en_attente" }, { state: "en_cours" }]);
  check(
    "aucune tâche close : le chiffre est absent, pas zéro",
    r.perTask === null && r.closed === 0,
    `perTask=${r.perTask}`,
  );
}

{
  const r = thermometer([], 90, [{ state: "terminee" }, { state: "a_valider" }, { state: "echouee" }]);
  check(
    "« à valider » compte comme du travail fait, « échouée » non",
    r.closed === 2 && r.perTask === 45,
    `closed=${r.closed} perTask=${r.perTask}`,
  );
}

/* --- longueur des fils */

{
  const t = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ messages: n * 10 }));
  const r = thermometer(t, 0, []);
  check("médiane et p90 sur dix fils", r.median === 60 && r.p90 === 100, `${r.median} / ${r.p90}`);
}

{
  const r = thermometer([{ messages: 0 }, { messages: 40 }, { messages: 0 }], 0, []);
  check(
    "un onglet ouvert et jamais utilisé n'est pas un fil",
    r.median === 40,
    `median=${r.median}`,
  );
}

{
  const r = thermometer([], 0, []);
  check("aucun fil : absent des deux côtés", r.median === null && r.p90 === null);
}

{
  const r = thermometer([{ messages: 7 }], 0, []);
  check("un seul fil : il est sa propre médiane", r.median === 7 && r.p90 === 7);
}

/* --- vérifications cochées */

{
  const r = thermometer([], 0, [
    { state: "terminee", checks: [{ done: true }, { done: false }] },
    { state: "a_valider", checks: [{ done: false }] },
  ]);
  check("une cochée sur trois écrites", r.done === 1 && r.written === 3, `${r.done}/${r.written}`);
}

{
  const r = thermometer([], 0, [{ state: "terminee" }, { state: "terminee", checks: [] }]);
  check(
    "aucune case écrite : zéro sur zéro, et pas une division",
    r.done === 0 && r.written === 0,
  );
}

{
  // L'état mesuré le 25 août 2026, celui qui a motivé le chiffre.
  const tasks = Array.from({ length: 30 }, () => ({
    state: "terminee",
    checks: Array.from({ length: 5 }, () => ({ done: false })),
  }));
  const r = thermometer([], 0, tasks);
  check("le cas réel : rien de coché sur beaucoup d'écrit", r.done === 0 && r.written === 150);
}

console.log(bad === 0 ? `${NL}Tous les cas passent.` : `${NL}${bad} en échec.`);
process.exit(bad === 0 ? 0 : 1);
