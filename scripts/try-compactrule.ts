/**
 * Les deux bords de la règle de compactage.
 *
 * `node --experimental-strip-types scripts/try-compactrule.ts`
 *
 * **Ce qu'on vérifie : le bord du haut.** Le bord du bas — « au moins cinquante
 * minutes de silence » — a toujours marché. C'est l'autre qui manquait, et son
 * absence a coûté une nuit : un Mac en veille se réveille seul pour sa
 * maintenance, le balayage repart, le silence mesuré vaut six heures, la
 * condition « au moins cinquante minutes » est encore vraie, et trois
 * conversations de plusieurs centaines de milliers de jetons partent en
 * compactage sur un cache expiré.
 *
 * Alors la moitié des cas d'ici sont des cas où il ne faut **rien** faire. Un
 * banc qui ne vérifie que les déclenchements laisse passer exactement le défaut
 * qu'on a payé.
 */
import { whyCompact, COLD_TTL, type Rule, type Weight } from "../src/lib/compactRule.ts";

const MIN = 60_000;
const NOW = 1_700_000_000_000;

/** Les réglages par défaut : silence à 50 min, plancher à 200 000, taille éteinte. */
const IDLE_ONLY: Rule = { idle: 50, ceiling: 0, floor: 200_000 };

let bad = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

/** Un fil de `used` jetons dont le dernier tour date de `min` minutes. */
const silent = (used: number, min: number) => ({ used, at: NOW - min * MIN });

function want(name: string, w: Weight, rule: Rule, expect: string | null) {
  const got = whyCompact(w, rule, NOW);
  check(name, got === expect, `attendu ${expect ?? "rien"}, obtenu ${got ?? "rien"}`);
}

/* --- le silence, entre ses deux bords */

want("avant le seuil, on laisse tranquille", silent(600_000, 30), IDLE_ONLY, null);
want("au seuil, on coupe", silent(600_000, 50), IDLE_ONLY, "idle");
want("dans la fenêtre, on coupe encore", silent(600_000, 59), IDLE_ONLY, "idle");

/* --- le bord du haut : ce qui manquait */

want("à l'heure pile, le cache est mort : on ne coupe plus", silent(600_000, 60), IDLE_ONLY, null);
want("la nuit de veille, six heures après", silent(895_000, 360), IDLE_ONLY, null);
want("et le lendemain matin", silent(335_000, 14 * 60), IDLE_ONLY, null);

{
  const w = { used: 600_000, at: NOW - COLD_TTL + 1 };
  check(
    "une milliseconde avant l'échéance, la fenêtre est encore ouverte",
    whyCompact(w, IDLE_ONLY, NOW) === "idle"
  );
}

/* --- le plancher de poids */

want("sous le plancher, le silence ne déclenche rien", silent(199_999, 55), IDLE_ONLY, null);
want("au plancher, il déclenche", silent(200_000, 55), IDLE_ONLY, "idle");

/* --- la règle éteinte, et le fil qui n'a jamais parlé */

want("silence éteint : rien", silent(900_000, 120), { ...IDLE_ONLY, idle: 0 }, null);
want(
  "sans horodatage, on ne sait pas depuis quand il se tait : rien",
  { used: 900_000, at: 0 },
  IDLE_ONLY,
  null
);

/* --- la taille, qui ne regarde pas l'heure */

const BOTH: Rule = { idle: 50, ceiling: 300_000, floor: 200_000 };

want("trop gros et froid : on coupe quand même", silent(400_000, 600), BOTH, "size");
want("trop gros et qui vient de parler", silent(400_000, 0), BOTH, "size");
want("les deux vraies : la taille nomme la coupe", silent(400_000, 55), BOTH, "size");
want("sous la taille, le silence reprend la main", silent(250_000, 55), BOTH, "idle");

/* --- juste après un compactage : le poids lu date d'avant la coupe
 *
 * Vu sur un fil v3 : 641 000 jetons, seuil à 600 000. Le compactage ramène le
 * fil à 33 000, mais rien ne renvoie de décompte, et le balayage relit 641 000
 * chaque minute — un résumé du résumé, puis dix « Not enough messages ». */

const SIZE_600: Rule = { idle: 50, ceiling: 600_000, floor: 200_000 };
const justCompacted = (used: number, min: number) => ({ ...silent(used, min), compacted: true });

want("compacté, poids périmé au-dessus du seuil : on ne relance pas", justCompacted(641_017, 1), SIZE_600, null);
want("compacté, et dix minutes plus tard non plus", justCompacted(641_017, 10), SIZE_600, null);
want("compacté puis silencieux : le silence ne relance pas non plus", justCompacted(641_017, 55), SIZE_600, null);
want(
  "un tour normal a suivi, toujours trop gros : on coupe",
  { ...silent(641_017, 1), compacted: false },
  SIZE_600,
  "size"
);

/* --- l'horloge du panneau, qui n'avance qu'à la minute */

{
  const w = { used: 600_000, at: NOW + 30_000 };
  check(
    "un horodatage devant l'horloge ne déclenche rien",
    whyCompact(w, IDLE_ONLY, NOW) === null
  );
}

console.log(bad === 0 ? "\ntout passe" : `\n${bad} raté(s)`);
process.exit(bad === 0 ? 0 : 1);
