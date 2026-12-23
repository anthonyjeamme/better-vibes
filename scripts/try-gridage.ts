/**
 * La section « Plus d'un jour » de la grille : qui y descend, qui reste en haut.
 *
 * `node --experimental-strip-types scripts/try-gridage.ts`
 */
import { isOld, type Family } from "../src/lib/gridAge.ts";

let bad = 0;
const check = (
  stale: boolean,
  family: Family | undefined,
  owes: boolean,
  want: boolean,
  label: string
) => {
  const got = isOld({ stale, family, owes });
  if (got !== want) bad++;
  console.log(`${got === want ? "ok " : "KO "} ${label} → ${got ? "en bas" : "en haut"}`);
};

check(true, "cold", false, true, "vieux, calme, rien à pousser");
check(true, "ready", false, true, "vieux, prêt");
check(false, "cold", false, false, "récent");
check(true, "needs", false, false, "vieux mais attend (plan, question, permission, publication)");
check(true, "failed", false, false, "vieux mais en échec");
check(true, "busy", false, false, "vieux mais au travail");
check(true, "cold", true, false, "vieux mais commit pas poussé");
check(true, undefined, false, false, "vieux, tuile pas encore annoncée");

process.exit(bad === 0 ? 0 : 1);
