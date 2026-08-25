/**
 * L'allocation par empreinte : qui part, qui attend.
 *
 * `node --experimental-strip-types scripts/try-footprint.ts`
 *
 * **Ce qu'on vérifie tient en une phrase : personne ne part sur une zone déjà
 * tenue, et personne n'attend pour rien.** Les deux moitiés comptent autant.
 * Un ordonnanceur trop prudent sérialise tout et rend le parallélisme
 * décoratif ; un ordonnanceur trop permissif met deux agents dans les mêmes
 * fichiers, et on paie une fusion.
 *
 * Le cas qui a motivé le banc est le dernier : **une tâche bloquée ne gèle pas
 * la file.** C'est facile à écrire de travers — une boucle qui s'arrête au
 * premier obstacle passe tous les autres cas et détruit tout l'intérêt, sans
 * qu'aucun test évident ne s'en aperçoive.
 */
import {
  EVERYWHERE,
  blockedBy,
  locksOf,
  schedulable,
} from "../src/lib/footprint.ts";

const KNOWN = ["agent", "atelier", "postes", "coquille"];
const NL = "\n";
let bad = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "RATÉ"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const t = (id: string, ...domain: string[]) => ({ id, domain });

/* --- les verrous d'une tâche */

check(
  "une zone déclarée devient son propre verrou",
  JSON.stringify(locksOf(t("a", "agent"), KNOWN)) === '["agent"]',
);

check(
  "deux zones font deux verrous",
  JSON.stringify(locksOf(t("a", "agent", "atelier"), KNOWN)) === '["agent","atelier"]',
);

check(
  "sans domaine, le verrou universel",
  JSON.stringify(locksOf(t("a"), KNOWN)) === `["${EVERYWHERE}"]`,
);

check(
  "une zone inconnue ne vaut pas verrou — elle ramène à l'universel",
  JSON.stringify(locksOf(t("a", "inventé"), KNOWN)) === `["${EVERYWHERE}"]`,
);

check(
  "projet sans domaine déclaré : tout le monde à l'universel",
  JSON.stringify(locksOf(t("a", "agent"), [])) === `["${EVERYWHERE}"]`,
);

/* --- qui bloque qui */

check(
  "zones disjointes : rien ne bloque",
  blockedBy(t("b", "atelier"), [t("a", "agent")], KNOWN) === null,
);

check(
  "même zone : bloqué, et on dit laquelle",
  blockedBy(t("b", "agent"), [t("a", "agent")], KNOWN) === "agent",
);

check(
  "chevauchement partiel : bloqué sur la zone commune",
  blockedBy(t("b", "atelier", "postes"), [t("a", "agent", "postes")], KNOWN) === "postes",
);

check(
  "une tâche sans domaine attend d'être seule",
  blockedBy(t("b"), [t("a", "agent")], KNOWN) === "agent",
);

check(
  "et elle bloque les autres tant qu'elle tourne",
  blockedBy(t("b", "coquille"), [t("a")], KNOWN) === "coquille",
);

check(
  "rien ne tourne : rien ne bloque",
  blockedBy(t("b", "agent"), [], KNOWN) === null,
);

check(
  "une tâche ne se bloque pas elle-même",
  blockedBy(t("a", "agent"), [t("a", "agent")], KNOWN) === null,
);

/* --- le choix de la file */

{
  const got = schedulable([t("1", "agent"), t("2", "atelier")], [], KNOWN, 2);
  check(
    "deux zones libres, deux places : les deux partent",
    got.length === 2,
    `parties : ${got.map((k) => k.id).join(", ")}`,
  );
}

{
  const got = schedulable([t("1", "agent"), t("2", "agent")], [], KNOWN, 2);
  check(
    "deux fois la même zone : une seule part, malgré la place libre",
    got.length === 1 && got[0].id === "1",
    `parties : ${got.map((k) => k.id).join(", ")}`,
  );
}

{
  const got = schedulable([t("1", "agent"), t("2", "atelier")], [t("0", "agent")], KNOWN, 2);
  check(
    "la zone tenue par ce qui tourne déjà compte",
    got.length === 1 && got[0].id === "2",
    `parties : ${got.map((k) => k.id).join(", ")}`,
  );
}

{
  // Le cas qui a motivé le banc.
  const got = schedulable(
    [t("1", "agent"), t("2", "atelier"), t("3", "postes")],
    [t("0", "agent")],
    KNOWN,
    3,
  );
  check(
    "une tâche bloquée ne gèle pas celles qui suivent",
    got.length === 2 && got[0].id === "2" && got[1].id === "3",
    `parties : ${got.map((k) => k.id).join(", ")} — « 1 » devait être sautée, pas bloquer la file`,
  );
}

{
  const got = schedulable([t("1", "agent"), t("2", "atelier")], [], KNOWN, 1);
  check(
    "les places restent le plafond",
    got.length === 1,
    `parties : ${got.map((k) => k.id).join(", ")}`,
  );
}

{
  const got = schedulable([t("1", "agent"), t("2", "atelier")], [], [], 2);
  check(
    "projet sans domaine : une seule part, quoi qu'il arrive",
    got.length === 1,
    `parties : ${got.map((k) => k.id).join(", ")}`,
  );
}

{
  const got = schedulable([t("1"), t("2")], [], KNOWN, 2);
  check(
    "deux tâches sans domaine se sérialisent",
    got.length === 1,
    `parties : ${got.map((k) => k.id).join(", ")}`,
  );
}

console.log(bad === 0 ? `${NL}Tous les cas passent.` : `${NL}${bad} en échec.`);
process.exit(bad === 0 ? 0 : 1);
