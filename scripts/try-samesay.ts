import { SameSay } from "../src/lib/sameSay.ts";

/**
 * Le battement allégé du poste : il ne se tait que s'il a déjà tout dit, tout
 * réussi, et récemment.
 */

let failed = 0;
function check(name: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "RATÉ"} ${name}`);
}

const MIN = 60_000;
const projects = [{ id: "p1", name: "Un", conversations: [{ id: "c1", title: "Fil", kind: "" }] }];
const s = new SameSay(10 * MIN);
const k = s.key("moi", "pc", projects);

check("au démarrage, rien n'a été dit : complet", !s.same(k, 0));
s.told(k, 0);
check("une minute après, rien de neuf : allégé", s.same(k, MIN));
check("neuf minutes après : encore allégé", s.same(k, 9 * MIN));
check("dix minutes après : on redit tout", !s.same(k, 10 * MIN));

s.told(k, 10 * MIN);
const renamed = s.key("moi", "pc", [{ ...projects[0], conversations: [{ id: "c1", title: "Fil renommé", kind: "" }] }]);
check("un titre changé : complet", !s.same(renamed, 11 * MIN));
const added = s.key("moi", "pc", [{ ...projects[0], conversations: [...projects[0].conversations, { id: "c2", title: "Neuf", kind: "" }] }]);
check("une conversation de plus : complet", !s.same(added, 11 * MIN));
check("une conversation de moins : complet", !s.same(s.key("moi", "pc", [{ ...projects[0], conversations: [] }]), 11 * MIN));
check("un projet décoché : complet", !s.same(s.key("moi", "pc", []), 11 * MIN));
check("un projet renommé : complet", !s.same(s.key("moi", "pc", [{ ...projects[0], name: "Autre" }]), 11 * MIN));
check("un autre compte : complet", !s.same(s.key("elle", "pc", projects), 11 * MIN));
check("une autre machine : complet", !s.same(s.key("moi", "pc2", projects), 11 * MIN));
check("et le même, toujours allégé", s.same(k, 11 * MIN));

s.forget();
check("après un échec : complet à la minute suivante", !s.same(k, 12 * MIN));
s.told(k, 12 * MIN);
check("l'horloge du poste reculée : complet", !s.same(k, 5 * MIN));

if (failed) {
  console.log(`\n${failed} essai(s) raté(s)`);
  process.exit(1);
}
console.log("\ntout passe");
