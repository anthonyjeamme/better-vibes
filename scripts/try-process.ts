/**
 * La machine à états des process, déroulée sur un process complet.
 *
 * `node --experimental-strip-types scripts/try-process.ts`
 *
 * `fixtures/process.yaml` est un exemple qui se sert de tout le format.
 */
import { readFileSync } from "node:fs";
import {
  answered, answersOf, checkInputs, enter, followed, globOf, inOrder, judged, needsHuman, pathsOf,
  bornAt, byAge, isTalk, lastWork, talkId, waysBack,
  promptFor, readPlace, readProcess, refOf, reportOf, shortName, taskName, tileWork, worked,
  type Run,
} from "../src/lib/process.ts";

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

const text = readFileSync(new URL("./fixtures/process.yaml", import.meta.url), "utf8");
const p = readProcess(text);
const place = readPlace("ports: { main: 8120, worktrees: { from: 8130, to: 8149 } }\nhuman: { name: X }");
const where = (r: Run) => `${r.step}/${r.phase}`;

is("quatre étapes", p.steps.map((s) => s.id), ["exploration", "sheet", "modeling", "validation"]);
is("entrées", p.inputs.map((i) => [i.name, i.required, i.choices.length]), [["request", true, 0], ["body", false, 2]]);
is("l'étape sans modèle", p.steps[3].role, "");
is("8120 est interdit", place.ports.avoid, [8120]);
is("un modèle changé sur ce poste", readProcess(text, { models: { artist: { model: "codex:x" } } }).models, {
  artist: "codex:x", modeler: "claude:default", checker: "claude:default",
});
throws("goto inconnu", () => readProcess(text.replace("goto: modeling }", "goto: nowhere }")), "nowhere");
throws("rôle inconnu", () => readProcess(text.replace("by: checker", "by: judge")), "judge");

is("nom court", ["a bandit", "Un moine errant, très vieux", "The old blind monk of the north", "bandit with a scar", "???"].map(shortName),
  ["bandit", "moine-errant", "old-blind-monk", "bandit", "task"]);
is("nom de la tâche", taskName(p, { request: "a bandit" }), "bandit");
throws("entrée obligatoire", () => checkInputs(p, { request: " " }), "required");
throws("choix inconnu", () => checkInputs(p, { request: "x", body: "robot" }), "not one of");

const base: Run = {
  format: 1, id: "bandit", process: p.id, title: "t", created: "", updated: "",
  inputs: { request: "a bandit" }, dir: "main/.better-vibes/process/item-design",
  files: { "./modeling.md": "DO IT", "./rules.md": "RULES" }, step: "", phase: "work", fails: {}, talks: [],
};

// Le chemin où tout va bien.
let r = enter(p, base, p.steps[0].id);
is("départ", where(r), "exploration/work");
r = worked(p, r);
is("porte humaine", [where(r), needsHuman(r)], ["exploration/gate", true]);
throws("choisir demande un texte", () => answered(p, r, "choose", ""), "asks for");
is("reprendre", where(answered(p, r, "retry", "trop sage")), "exploration/work");
is("abandonner", [answered(p, r, "abandon", "").phase, answered(p, r, "abandon", "").outcome], ["done", "abandon"]);
r = answered(p, r, "choose", "2, plus grand");
is("gestes d'après", [where(r), r.after], ["exploration/after", { do: ["commit-idea"], goto: "sheet" }]);
r = followed(p, r);
is("la fiche, avec les remarques", [where(r), r.feedback?.text], ["sheet/work", "2, plus grand"]);
r = judged(p, worked(p, r), true, "");
is("vérifiée", r.after, { do: ["commit-sheet"], goto: "modeling" });
r = followed(p, r);
is("modélisation", where(r), "modeling/work");

// Trois échecs, puis l'humain.
let f = r;
for (const n of [1, 2]) {
  f = judged(p, worked(p, f), false, `raté ${n}`);
  is(`échec ${n}`, [where(f), f.fails.modeling, f.feedback?.text], ["modeling/work", n, `raté ${n}`]);
}
f = judged(p, worked(p, f), false, "raté 3");
is("épuisé", [where(f), f.exhausted, answersOf(p, f).answers.map((a) => [a.name, a.goto])], [
  "modeling/gate", true,
  [["accept-as-is", "validation"], ["retry", "modeling"], ["revise-sheet", "sheet"], ["abandon", "end"]],
]);
is("accepter fusionne quand même", answered(p, f, "accept-as-is", "").after?.do.length, 4);
is("reprendre remet le compteur", answered(p, f, "retry", "").fails.modeling, 0);

r = followed(p, judged(p, worked(p, r), true, ""));
is("validation, sans agent", where(r), "validation/gate");
is("retour au modèle", where(answered(p, r, "rework-model", "bras")), "modeling/work");
is("approuvé", followed(p, answered(p, r, "approve", "")).phase, "done");

// Ce que la vue montre.
is("revenir, si une réponse y mène", waysBack(p, r), { modeling: "rework-model", sheet: "rework-sheet" });
is("pas en plein travail", waysBack(p, { ...r, phase: "work" }), {});
const born = 1_798_000_000_000;
is("un fil d'étape", [isTalk(talkId(born, "ab12")), isTalk("cmy5o8a5m0"), bornAt(talkId(born, "ab12"))], [true, false, born]);
const twice = { ...base, talks: [1, 2].map((n) => ({ id: talkId(born + n * 1000, "aaaa"), step: "sheet", role: "work" as const, attempt: n })) };
is("le dernier essai d'abord", byAge([{ stamp: born + 1500 }, { stamp: born + 2500 }], lastWork(twice, "sheet")), {
  now: [{ stamp: born + 2500 }], old: [{ stamp: born + 1500 }],
});

// Les chemins.
is("deux fichiers", pathsOf(p.steps[0].produces.idea, place, base), [
  "main/docs/art/ideas/bandit.png", "main/docs/art/ideas/bandit.md",
]);
is("numérotés", globOf(refOf(p, base, place, "exploration.concepts").paths[0]), ".better-vibes/runs/bandit/exploration/concept-*.png");
const wt: Run = { ...base, step: "modeling", worktree: { folder: "worktrees/bandit", branch: "bandit", ready: true, port: 8131, server: "run-1" } };
is("le code est dans le worktree", pathsOf("{code}/tools/{task}.mjs", place, wt), ["worktrees/bandit/tools/bandit.mjs"]);
is("sans worktree, dans main", pathsOf("{code}/README.md", place, base), ["main/README.md"]);

// Les consignes.
const told = { root: "C:\\p", place, cwd: "worktrees/bandit", found: new Set(["main/README.md"]), language: "French" };
const said = promptFor(p, wt, "work", told);
is("consignes de l'étape et règles", [said.includes("DO IT"), said.includes("RULES")], [true, true]);
is("un optionnel absent n'est pas dans les entrées", /- \*\*validation\.remarks/.test(said), false);
is("le port", said.includes("http://localhost:8131"), true);
is("trouvé, manquant", [said.includes("C:/p/main/README.md\n"), said.includes("code-rules.md (missing)")], [true, true]);
is("la fiche du vérificateur", promptFor(p, { ...base, step: "sheet" }, "check", told).includes("Write your report"), true);

// Ce que rend l'agent.
is("un bloc", reportOf('ok\n```json\n{"done": true, "summary": "a } b"}\n```', "work")?.summary, "a } b");
is("pas de bloc", reportOf("j'ai une question ?", "work"), null);
is("un vérificateur sans verdict", reportOf('```json\n{"done": true}\n```', "check"), null);
is("un verdict", reportOf('```json\n{"done": true, "passed": false, "failed": ["a"]}\n```', "check")?.failed, ["a"]);

// La liste des tâches : ce qui attend l'humain, puis ce qui avance, puis le fini.
const at = (id: string, more: Partial<Run>): Run => ({ ...base, id, phase: "work", ...more });
const mixed = [at("finie", { phase: "done", updated: "5" }), at("avance", { updated: "4" }), at("demande", { updated: "2" }), at("porte", { phase: "gate", updated: "3" }), at("bloquee", { blocked: "x", updated: "1" })];
is("l'ordre des tâches", inOrder(mixed, ["demande"]).map((r) => r.id), ["porte", "demande", "bloquee", "avance", "finie"]);

// La grille : le travail d'une tâche, sur sa tuile et sur celle qui l'a lancée.
const tab = (doc: string) => ({ id: "t", kind: "process", doc });
is("la tuile d'une tâche", ["avance", "porte", "bloquee", "demande", "finie", ""].map((d) => tileWork(tab(d), mixed, ["demande"])), ["busy", "needs", "needs", "needs", null, null]);
const talk = { id: "c1", kind: "", doc: "" };
const mine = (more: Partial<Run>, asks: string[] = []) => tileWork(talk, [at("x", { asker: { conversation: "c1", title: "" }, ...more })], asks);
is("la tuile de la conversation qui l'a lancée", [mine({}), mine({}, ["x"]), mine({ phase: "gate" }), mine({ phase: "done" }), tileWork(talk, mixed, [])], ["busy", null, null, null, null]);

process.exit(bad === 0 ? 0 : 1);
