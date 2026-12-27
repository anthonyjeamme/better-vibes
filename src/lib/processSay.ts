/**
 * **Un process et ses tâches, dits en phrases** : ce que lisent l'assistant
 * vocal (`voir_process`, `lire_tache`) et l'agent d'une conversation
 * (`process_list`, `process_read`).
 *
 * Un seul texte pour les deux : seuls changent les noms des identifiants à
 * redonner. Pur, comme `process.ts` ; `store/processTools.ts` va chercher les
 * faits. Banc : `scripts/try-process-say.ts`.
 */
import {
  answersOf,
  attempt,
  needsHuman,
  over,
  stepOf,
  type Answer,
  type Process,
  type Run,
} from "./process.ts";

/** À qui l'on parle : les noms des paramètres de ses outils. */
export type To = "voice" | "agent";
const IDS: Record<To, { process: string; task: string }> = {
  voice: { process: "process_id", task: "tache_id" },
  agent: { process: "process", task: "task" },
};

/** Sans accents, casse ni ponctuation : « Accept as is » désigne `accept-as-is`. */
const loose = (s: string) =>
  s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const pick = <T>(all: T[], name: (x: T) => string, want: string): T | undefined =>
  all.find((x) => name(x) === want) ?? all.find((x) => loose(want) !== "" && loose(name(x)) === loose(want));

export function findProcess(all: Process[], want: string): Process {
  const p = pick(all, (x) => x.id, want) ?? pick(all, (x) => x.name, want);
  if (p) return p;
  const known = all.map((x) => x.id).join(", ");
  throw new Error(`Pas de process « ${want} » dans ce projet. ${known ? `Process : ${known}.` : "Il n'en déclare aucun."}`);
}

/**
 * Les valeurs données, ramenées à ce que le process attend. Une dictée met une
 * majuscule de trop ; un nom inconnu, lui, est une valeur qui se perdrait.
 */
export function matchInputs(p: Process, given: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(given)) {
    if (v === null || v === undefined) continue;
    const i = pick(p.inputs, (x) => x.name, k);
    if (!i) {
      throw new Error(`Entrée inconnue : ${k}. Attendues : ${p.inputs.map((x) => x.name).join(", ") || "aucune"}.`);
    }
    const said = String(v).trim();
    out[i.name] = i.choices.length ? pick(i.choices, (c) => c, said) ?? said : said;
  }
  for (const i of p.inputs) {
    if (i.required && !out[i.name]) throw new Error(`Entrée obligatoire manquante : ${i.name}. Rien n'est lancé.`);
    if (out[i.name] && i.choices.length && !i.choices.includes(out[i.name])) {
      throw new Error(`${i.name} : « ${out[i.name]} » n'existe pas. Valeurs : ${i.choices.join(", ")}.`);
    }
  }
  return out;
}

export function findAnswer(p: Process, r: Run, want: string): Answer {
  const all = answersOf(p, r).answers;
  const a = pick(all, (x) => x.name, want);
  if (!a) throw new Error(`Réponse inconnue : « ${want} ». Possibles : ${all.map((x) => x.name).join(", ")}.`);
  return a;
}

/**
 * **Quelle question attend**, pour répondre à celle qu'on a lue et pas à la
 * suivante : deux portes peuvent offrir la même réponse, et un « ok » dit pour
 * la première validerait la seconde sans que personne l'ait vue.
 */
export const gateMark = (r: Run) => `${r.step}-${r.talks.length}`;

/** La seule réponse à une étape bloquée qui ne soit pas dans le process. */
export const REDO = "refaire";

export function stateOf(r: Run): string {
  if (r.phase === "stopped") return "arrêtée";
  if (r.phase === "done") return r.outcome ? `terminée (${r.outcome})` : "terminée";
  if (r.blocked) return "bloquée";
  return needsHuman(r) ? "attend l'humain" : "en cours";
}

/** Au-delà, une liste ne s'écoute plus. */
const RECENT = 8;

export function sayProcesses(
  processes: { process: Process | null; dir: string; error: string }[],
  runs: Run[],
  to: To
): string {
  const ids = IDS[to];
  const from: "human" | "agent" = to === "agent" ? "agent" : "human";
  const out: string[] = [];
  if (!processes.length) out.push("Ce projet ne déclare aucun process.");
  for (const l of processes) {
    if (!l.process) {
      out.push(`- ${l.dir.slice(l.dir.lastIndexOf("/") + 1)} : illisible (${l.error})`);
      continue;
    }
    const p = l.process;
    const no = p.from.includes(from) ? "" : ` — ne peut pas être lancé ${from === "agent" ? "par un agent" : "à la main"}`;
    out.push(`- « ${p.name} » [${ids.process}: ${p.id}]${no}`);
    out.push(`    Étapes : ${p.steps.map((s) => s.name).join(", ")}.`);
    if (!p.inputs.length) out.push("    Sans entrée.");
    for (const i of p.inputs) {
      const what = i.choices.length ? `une valeur parmi ${i.choices.join(", ")}` : "texte";
      out.push(`    · ${i.name} : ${what}, ${i.required ? "obligatoire" : "facultatif"}`);
    }
  }
  // Ce qui attend l'humain d'abord, puis ce qui tourne, puis le reste.
  const rank = (r: Run) => (over(r) ? 2 : needsHuman(r) ? 0 : 1);
  const tasks = [...runs].sort((a, b) => rank(a) - rank(b) || b.updated.localeCompare(a.updated));
  const shown = tasks.filter((r, i) => !over(r) || i < RECENT);
  if (shown.length) {
    out.push("Tâches :");
    for (const r of shown) out.push(`- « ${r.title} » [${ids.task}: ${r.id}] — ${stateOf(r)}${over(r) ? "" : `, étape ${r.step}`}`);
    if (tasks.length > shown.length) out.push(`(${tasks.length - shown.length} plus anciennes)`);
  }
  return out.join("\n");
}

export interface Facts {
  p: Process;
  run: Run;
  /** Les derniers rendus, et l'étape dont ils viennent (vide : de toutes). */
  files: string[];
  filesOf: string;
  /** Les textes de ces rendus, quand une décision en dépend. */
  texts: { path: string; text: string }[];
  /** La conversation au travail : son titre, ce qu'elle fait, si elle attend. */
  talk?: { title: string; doing: string; asks: boolean };
  to: To;
}

const FILES = 12;
const TEXT = 3000;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function sayAnswer(p: Process, a: Answer): string {
  const goto = a.goto === "end" ? "la tâche s'arrête là" : `suite : « ${p.steps.find((s) => s.id === a.goto)?.name ?? a.goto} »`;
  const asks = a.asks ? ` ; remarques ${a.optional ? "facultatives" : "obligatoires"} : ${a.asks}` : "";
  return `  - ${a.name} (${goto}${asks})`;
}

export function sayTask(f: Facts): string {
  const { p, run: r, to } = f;
  const step = stepOf(p, r);
  const at = p.steps.indexOf(step);
  const out = [`« ${r.title} » [${IDS[to].task}: ${r.id}] — ${stateOf(r)}.`];
  if (!over(r)) out.push(`Étape ${at + 1} sur ${p.steps.length} : « ${step.name} ».`);
  if (r.asker) out.push(`Lancée par un agent, depuis la conversation « ${r.asker.title} ».`);

  if (r.blocked) {
    out.push(`Bloquée : ${r.blocked}`);
    const talk = f.talk ? `écrire dans la conversation « ${f.talk.title} » pour lui répondre, ou ` : "";
    out.push(`Attend l'humain [porte: ${gateMark(r)}] : ${talk}répondre « ${REDO} » (l'étape recommence dans une conversation neuve).`);
  } else if (r.phase === "gate") {
    const g = answersOf(p, r);
    const max = step.gate?.type === "automatic" ? step.gate.failure.max : 0;
    const question = r.exhausted ? `Le vérificateur a refusé ${max} fois de suite.` : g.question;
    out.push(`Attend l'humain [porte: ${gateMark(r)}] : ${question || "que décide-t-il ?"}`);
    out.push("Réponses possibles :", ...g.answers.map((a) => sayAnswer(p, a)));
  } else if (!over(r)) {
    const role = r.phase === "check" ? "un vérificateur juge le travail" : r.phase === "after" ? "l'agent fait les gestes d'après la validation" : "l'agent travaille";
    const max = step.gate?.type === "automatic" ? ` sur ${step.gate.failure.max}` : "";
    out.push(`En ce moment : ${f.talk ? role : "préparation de l'étape"}, essai ${attempt(r)}${max}.`);
    if (f.talk?.asks) out.push(`Il attend une réponse dans sa conversation, « ${f.talk.title} ».`);
    else if (f.talk?.doing) out.push(`Il en est à : ${cut(f.talk.doing, 200)}`);
  }
  if (r.feedback?.answer === "failed" && r.feedback.text) {
    out.push(`Dernier refus du vérificateur : ${cut(r.feedback.text, 1200)}`);
  }
  const last = [...r.talks].reverse().find((t) => t.summary);
  if (last?.summary) {
    const who = p.steps.find((s) => s.id === last.step)?.name ?? last.step;
    out.push(`Dernier compte rendu (« ${who} ») : ${cut(last.summary, 1200)}`);
  }
  if (f.files.length) {
    const more = f.files.length > FILES ? ` (et ${f.files.length - FILES} autres)` : "";
    const path = (x: string) => (to === "agent" ? `\`${x}\`` : x);
    out.push(`${f.filesOf ? `Derniers rendus (« ${f.filesOf} »)` : "Rendus"} : ${f.files.slice(0, FILES).map(path).join(", ")}${more}`);
  }
  let room = TEXT;
  for (const t of f.texts) {
    if (room <= 0) break;
    out.push(`Contenu de ${t.path} :\n${cut(t.text.trim(), room)}`);
    room -= t.text.length;
  }
  return out.join("\n");
}

/** Ce que reçoit la conversation dont l'agent avait lancé la tâche. */
export function sayEnd(r: Run, files: string[]): string {
  const how = r.phase === "stopped" ? "a été arrêtée par l'humain" : `est terminée${r.outcome ? ` (réponse de l'humain : ${r.outcome})` : ""}`;
  const last = [...r.talks].reverse().find((t) => t.summary)?.summary;
  return [
    `La tâche « ${r.title} » [task: ${r.id}], que tu avais lancée, ${how}.`,
    last ? `Dernier compte rendu : ${cut(last, 1200)}` : "",
    files.length ? `Rendus : ${files.slice(0, FILES).map((x) => `\`${x}\``).join(", ")}` : "",
    "Message automatique de Better Vibes. Reprends ce que tu avais à en faire, ou dis simplement à l'humain que c'est fini. process_read donne le détail.",
  ]
    .filter(Boolean)
    .join("\n");
}
