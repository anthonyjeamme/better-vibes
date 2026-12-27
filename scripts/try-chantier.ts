/**
 * Le chantier : son état déduit, sa fiche bornée, et ce que reçoit son chef.
 *
 * `node --experimental-strip-types scripts/try-chantier.ts`
 */
import {
  chiefId, isChief, LIMITS, promptFor, rewrite, running, statusOf,
  type Chantier, type Seen,
} from "../src/lib/chantier.ts";
import { isTalk } from "../src/lib/process.ts";

let bad = 0;
const is = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "KO "} ${label}${ok ? "" : ` → ${JSON.stringify(got)}, attendu ${JSON.stringify(want)}`}`);
};
const throws = (label: string, f: () => unknown, part: string) => {
  try {
    f();
    is(label, "rien levé", part);
  } catch (e) {
    is(label, String(e).includes(part), true);
  }
};

is("sans sous-tâche", statusOf([]), "empty");
is("une question passe devant tout", statusOf(["done", "working", "failed", "needs"]), "needs");
is("un échec ne se cache pas derrière le travail", statusOf(["working", "failed"]), "failed");
is("au travail tant qu'une avance", statusOf(["ready", "working", "done"]), "working");
is("rendu n'est pas fini", statusOf(["ready", "done"]), "ready");
is("fini quand tout l'est", statusOf(["done", "done"]), "done");

const id = chiefId(Date.now(), "ab12");
is("le chef se reconnaît", isChief(id), true);
is("et n'est pas une étape de process", isTalk(id), false);
is("une conversation ordinaire n'est pas un chef", isChief("cmy5unn2kv0"), false);

const sheet = { goal: "But", state: "Ancien", decisions: ["A"] };
is("ce qui n'est pas donné reste", rewrite(sheet, { state: "Neuf" }), { goal: "But", state: "Neuf", decisions: ["A"] });
is("les décisions se remplacent", rewrite(sheet, { decisions: ["B", " "] }).decisions, ["B"]);
is("l'état peut se vider", rewrite(sheet, { state: "" }).state, "");
throws("le but ne se vide pas", () => rewrite(sheet, { goal: " " }), "vide");
throws("état trop long refusé", () => rewrite(sheet, { state: "x".repeat(LIMITS.state + 1) }), "plus court");
throws("trop de décisions", () => rewrite(sheet, { decisions: Array(9).fill("d") }), "fusionne");
throws("décision trop longue", () => rewrite(sheet, { decisions: ["x".repeat(301)] }), "trop longue");
throws("décisions en texte", () => rewrite(sheet, { decisions: "A" }), "liste");

const make = (n: number): { c: Chantier; seen: Record<string, Seen> } => ({
  c: {
    format: 1, id: "c", title: "Titre", created: "", updated: "", sheet,
    subs: Array.from({ length: n }, (_, i) => ({ kind: "conversation" as const, id: `s${i}`, title: `Sous ${i}`, created: "" })),
    turns: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, at: "", text: `question ${i}.`, reply: "r".repeat(5000) })),
  },
  seen: Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { state: "done" as const, line: "l".repeat(900) }])),
});
const small = make(8);
const big = make(500);
const said = promptFor(big.c, big.seen, "où en est-on ?");
is("la consigne ne grossit pas avec le chantier", said.length - promptFor(small.c, small.seen, "où en est-on ?").length < 100, true);
is("les vieilles closes sont comptées", said.includes("et 494 plus anciennes"), true);
is("les deux derniers échanges seulement", [said.includes("question 499."), said.includes("question 498."), said.includes("question 497.")], [true, true, false]);
is("le message en dernier", said.endsWith("où en est-on ?"), true);
big.seen.s0 = { state: "working", line: "" };
is("une ancienne qui travaille reste visible", promptFor(big.c, big.seen, "x").includes("[s0] Sous 0 (conversation) : au travail"), true);

is("personne au travail", running(small.c), undefined);
is("le tour sans réponse", running({ ...small.c, turns: [{ id: "z", at: "", text: "x" }] })?.id, "z");

console.log(bad ? `\n${bad} KO` : "\ntout passe");
process.exit(bad ? 1 : 0);
