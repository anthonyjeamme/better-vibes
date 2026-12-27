/**
 * Les process dits en phrases, pour l'assistant vocal et l'agent.
 *
 * `node --experimental-strip-types scripts/try-process-say.ts`
 */
import { readFileSync } from "node:fs";
import { answered, enter, followed, judged, moving, readProcess, worked, type Run } from "../src/lib/process.ts";
import {
  findAnswer, findProcess, gateMark, matchInputs, sayEnd, sayProcesses, sayTask, stateOf, type Facts,
} from "../src/lib/processSay.ts";

let bad = 0;
const is = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "KO "} ${label}${ok ? "" : ` → ${JSON.stringify(got)}, attendu ${JSON.stringify(want)}`}`);
};
const has = (label: string, text: string, ...parts: string[]) =>
  is(label, parts.filter((p) => !text.includes(p)), []);
const throws = (label: string, f: () => unknown, part: string) => {
  let said = "rien levé";
  try { f(); } catch (e) { said = String(e); }
  is(label, said.includes(part) || said, true);
};

const p = readProcess(readFileSync(new URL("./fixtures/process.yaml", import.meta.url), "utf8"));
const base: Run = {
  format: 1, id: "bandit", process: p.id, title: "Objet · bandit", created: "", updated: "2026-01-01",
  inputs: { request: "a bandit" }, dir: "", files: {}, step: "", phase: "work", fails: {}, talks: [],
};
const facts = (run: Run, more: Partial<Facts> = {}): Facts => ({ p, run, files: [], filesOf: "", texts: [], to: "voice", ...more });

// Ce qu'on donne pour lancer.
is("une casse de trop", matchInputs(p, { Request: "un bandit", body: p.inputs[1].choices[0].toUpperCase() }), {
  request: "un bandit", body: p.inputs[1].choices[0],
});
throws("entrée inconnue", () => matchInputs(p, { request: "x", taille: 3 }), "taille");
throws("entrée manquante", () => matchInputs(p, {}), "request");
throws("valeur inconnue", () => matchInputs(p, { request: "x", body: "robot" }), p.inputs[1].choices[0]);
is("par son nom", findProcess([p], p.name.toUpperCase()).id, p.id);
throws("process inconnu", () => findProcess([p], "???"), p.id);

// La liste.
const gate = worked(p, enter(p, base, p.steps[0].id));
const old = Array.from({ length: 12 }, (_, i): Run => ({ ...base, id: `vieux-${i}`, title: `v${i}`, phase: "done", step: "validation" }));
const list = sayProcesses([{ process: p, dir: "x", error: "" }, { process: null, dir: "a/casse", error: "boum" }], [...old, gate], "voice");
has("la liste", list, `[process_id: ${p.id}]`, "request : texte, obligatoire", p.inputs[1].choices.join(", "), "casse : illisible (boum)", "[tache_id: bandit]", "plus anciennes");
is("ce qui attend l'humain d'abord", list.indexOf("bandit]") < list.indexOf("vieux-"), true);
has("les mots de l'agent", sayProcesses([{ process: p, dir: "x", error: "" }], [gate], "agent"), `[process: ${p.id}]`, "[task: bandit]");

// Une porte.
const said = sayTask(facts(gate, { files: ["a/1.png"], filesOf: "Idées" }));
has("une porte", said, "attend l'humain", `[porte: ${gateMark(gate)}]`, "choose", "remarques obligatoires", "a/1.png");
is("sa réponse, dite autrement", findAnswer(p, gate, "Choose").name, "choose");
throws("réponse inconnue", () => findAnswer(p, gate, "peut-être"), "choose");
is("la question suivante a une autre marque",
  gateMark(gate) === gateMark({ ...gate, talks: [{ id: "p", step: gate.step, role: "work", attempt: 1 }] }), false);
has("contenu montré", sayTask(facts(gate, { texts: [{ path: "a.md", text: "bonjour" }] })), "a.md", "bonjour");

// Au travail, bloquée, épuisée, finie.
const work = enter(p, base, "modeling");
is("elle avance seule", [moving(work), moving(gate), moving({ ...work, blocked: "x" })], [true, false, false]);
has("au travail", sayTask(facts(work, { talk: { title: "bandit · M", doing: "npm test", asks: false } })), "l'agent travaille", "essai 1 sur 3", "npm test");
has("elle attend dans son fil", sayTask(facts(work, { talk: { title: "bandit · M", doing: "", asks: true } })), "Il attend une réponse", "bandit · M");
has("bloquée", sayTask(facts({ ...work, blocked: "plus de jetons" })), "plus de jetons", "refaire", "[porte:");
let f = work;
for (const n of [1, 2, 3]) f = judged(p, worked(p, f), false, `raté ${n}`);
has("épuisée", sayTask(facts(f)), "refusé 3 fois", "raté 3", "accept-as-is");
const end = answered(p, gate, "abandon", "");
is("finie", stateOf(end), "terminée (abandon)");
const from: Run = { ...end, from: "agent", asker: { conversation: "c1", title: "Décor" }, talks: [{ id: "p1", step: "exploration", role: "work", attempt: 1, summary: "trois idées" }] };
has("qui l'a lancée", sayTask(facts(from)), "Décor");
has("la fin, pour l'agent", sayEnd(from, ["C:/x/a.png"]), "abandon", "trois idées", "`C:/x/a.png`", "[task: bandit]");
is("suite intacte", followed(p, answered(p, gate, "choose", "2")).step, "sheet");

if (bad) process.exit(1);
console.log("tout est bon");
