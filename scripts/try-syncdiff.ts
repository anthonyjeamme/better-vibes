import { planConversations, planProjects, sameInstant } from "../src/lib/syncDiff.ts";

/**
 * La synchronisation complète n'écrit que ce qui manque ou a changé : plus
 * aucune réécriture identique toutes les dix minutes.
 */

let failed = 0;
function check(name: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "RATÉ"} ${name}`);
}

const ALL = { kind: true, archived: true };
const wanted = [
  { local_id: "a", title: "Fil A", kind: "", archived_at: "" },
  { local_id: "b", title: "Fil B", kind: "doc", archived_at: "2026-12-20T10:00:00Z" },
];
const had = [
  { id: "1", local_id: "a", title: "Fil A", kind: "", archived_at: null },
  { id: "2", local_id: "b", title: "Fil B", kind: "doc", archived_at: "2026-12-20T10:00:00+00:00" },
];

let p = planConversations("P", wanted, had, ALL);
check("rien n'a changé : rien à écrire", p.write.length === 0);
check("rien n'a changé : rien à effacer", p.gone.length === 0);
check("les lignes justes restent reliées", p.kept.get("a") === "1" && p.kept.get("b") === "2");

p = planConversations("P", [{ ...wanted[0], title: "Renommé" }, wanted[1]], had, ALL);
check("un titre changé : cette ligne seule", p.write.length === 1 && p.write[0].local_id === "a");
check("la ligne écrite porte toutes ses colonnes", p.write[0].kind === "" && p.write[0].archived_at === null);

p = planConversations("P", [...wanted, { local_id: "c", title: "Neuf", kind: "", archived_at: "" }], had, ALL);
check("une conversation neuve : elle seule", p.write.length === 1 && p.write[0].local_id === "c");

p = planConversations("P", [wanted[0], { ...wanted[1], archived_at: "" }], had, ALL);
check("désarchivée : réécrite", p.write.length === 1 && p.write[0].archived_at === null);

p = planConversations("P", [{ ...wanted[0], archived_at: "2026-12-22T08:00:00Z" }, wanted[1]], had, ALL);
check("archivée : réécrite", p.write.length === 1 && p.write[0].archived_at === "2026-12-22T08:00:00Z");

p = planConversations("P", [{ ...wanted[0], kind: "chain" }, wanted[1]], had, ALL);
check("nature changée : réécrite", p.write.length === 1);

p = planConversations("P", [{ ...wanted[0], kind: "chain" }, wanted[1]], had, { kind: false, archived: false });
check("sans la colonne kind : la nature ne compte pas", p.write.length === 0);
check("sans les colonnes : on ne les écrit pas", planConversations("P", [{ local_id: "z", title: "t", kind: "", archived_at: "" }], [], { kind: false, archived: false }).write.every((r) => !("kind" in r) && !("archived_at" in r)));

p = planConversations("P", [wanted[1]], had, ALL);
check("une conversation partie du poste : effacée", p.gone.length === 1 && p.gone[0] === "1");

p = planConversations("P", wanted, [], ALL);
check("une base qui a tout perdu : tout réécrit", p.write.length === 2);

check("dates égales malgré l'écriture", sameInstant("2026-12-20T10:00:00.000Z", "2026-12-20T10:00:00+00:00"));
check("vide et absent se valent", sameInstant("", null) && sameInstant(undefined, ""));
check("une date et rien diffèrent", !sameInstant("2026-12-20T10:00:00Z", null));

const pp = planProjects("M", [{ local_id: "x", name: "X" }, { local_id: "y", name: "Y2" }], [
  { id: "10", local_id: "x", name: "X" },
  { id: "11", local_id: "y", name: "Y" },
  { id: "12", local_id: "z", name: "Z" },
], "now");
check("projets : seul le renommé est écrit", pp.write.length === 1 && pp.write[0].local_id === "y");
check("projets : le décoché est effacé", pp.gone.length === 1 && pp.gone[0] === "12");
check("projets : le juste reste relié", pp.kept.get("x") === "10");

if (failed) {
  console.log(`\n${failed} échec(s)`);
  process.exit(1);
}
console.log("\ntout passe");
