/**
 * **Un process : lire son YAML, et savoir ce qui vient ensuite.**
 *
 * Pur, donc : du texte et un état entrent, un état sort. Rien ici ne lance un
 * agent ni n'écrit un fichier — c'est `store/process.ts` qui le fait, en
 * regardant la phase que ces fonctions rendent. Banc : `scripts/try-process.ts`.
 *
 * Rien non plus ne connaît un process en particulier. Le format est décrit dans
 * le `README.md` du dossier `process/` du projet.
 *
 * Les consignes envoyées aux agents sont en anglais, comme les fichiers des
 * process.
 */
import { parse, stringify } from "yaml";

// ---------------------------------------------------------------- le format

type Raw = Record<string, unknown>;

export interface Input {
  name: string;
  required: boolean;
  choices: string[];
}

export interface Move {
  do: string[];
  goto: string;
}

export interface Answer extends Move {
  name: string;
  /** Ce qu'on demande d'écrire avec cette réponse. Vide : rien. */
  asks: string;
  /** On peut l'envoyer sans rien écrire. */
  optional: boolean;
}

export type Gate =
  | { type: "human"; shows: string[]; question: string; answers: Answer[] }
  | {
      type: "automatic";
      by: string;
      success: Move;
      failure: { goto: string; with: string; max: number };
      exhausted: { shows: string[]; answers: Answer[] };
    };

export interface Step {
  id: string;
  name: string;
  /** Le rôle, une clé de `models`. Vide : aucun agent ne travaille ici. */
  role: string;
  worktree: { folder: string; branch: string; from: string; setup: string[]; server: string } | null;
  instructions: string;
  receives: string[];
  produces: Record<string, string>;
  gate: Gate | null;
  raw: Raw;
}

export interface Process {
  id: string;
  name: string;
  rules: string;
  from: string[];
  inputs: Input[];
  task: string;
  models: Record<string, string>;
  folders: Record<string, string>;
  steps: Step[];
}

/** Ce que `workspace.yaml` dit de ce poste. */
export interface Place {
  main: string;
  worktrees: string;
  runs: string;
  chantiers: string;
  captures: string;
  ports: { from: number; to: number; avoid: number[] };
  human: string;
  overrides: Raw;
}

const obj = (v: unknown): Raw =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : v ? [str(v)] : []);
const bare = (p: string) => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");

/** Les valeurs du poste par-dessus celles du dépôt ; ce qui n'est pas dit reste. */
export function merge(base: unknown, over: unknown): unknown {
  if (over === undefined || over === null) return base;
  if (Array.isArray(over) || typeof over !== "object") return over;
  const out: Raw = { ...obj(base) };
  for (const [k, v] of Object.entries(over as Raw)) out[k] = merge(out[k], v);
  return out;
}

export function readPlace(text: string | null): Place {
  const raw = obj(text ? parse(text) : null);
  const paths = obj(raw.paths);
  const ports = obj(raw.ports);
  const range = obj(ports.worktrees);
  return {
    main: bare(str(paths.main) || "main"),
    worktrees: bare(str(paths.worktrees) || "worktrees"),
    runs: bare(str(paths.runs) || ".better-vibes/runs"),
    chantiers: bare(str(paths.chantiers) || ".better-vibes/chantiers"),
    captures: bare(str(paths.captures) || ".better-vibes/captures"),
    ports: {
      from: Number(range.from) || 8130,
      to: Number(range.to) || 8149,
      // Un port nommé là est à quelqu'un : aucun worktree ne le prend.
      avoid: Object.values(ports).filter((p): p is number => typeof p === "number"),
    },
    human: str(obj(raw.human).name),
    overrides: obj(raw.overrides),
  };
}

/** Où sont les process, d'après `repo.yaml`. */
export function processesDir(main: string, repo: string | null): string {
  const said = repo ? str(obj(parse(repo)).processes) : "";
  return `${main}/.better-vibes/${bare(said || "./process")}`;
}

const answerOf = (name: string, v: unknown): Answer => {
  const a = obj(v);
  return { name, asks: str(a.asks_for), optional: false, do: list(a.do), goto: str(a.goto) };
};

/**
 * Lit un process, ou dit pourquoi il ne tient pas.
 *
 * **Tout est vérifié avant de lancer** : un `goto` vers une étape qui n'existe
 * pas se découvrirait sinon une heure plus tard, une fois le travail fait.
 */
export function readProcess(text: string, over?: unknown): Process {
  const raw = obj(merge(parse(text), over));
  const wrong: string[] = [];
  const steps = Array.isArray(raw.steps) ? raw.steps.map(obj) : [];
  const ids = steps.map((s) => str(s.id));
  const models: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(raw.models))) {
    models[k] = typeof v === "string" ? v : str(obj(v).model);
  }
  if (!raw.id) wrong.push("`id` is missing");
  if (steps.length === 0) wrong.push("`steps` is empty");
  if (new Set(ids).size !== ids.length || ids.some((i) => !i)) {
    wrong.push("every step needs its own `id`");
  }

  const target = (where: string, goto: string, next: string): string => {
    if (!goto) return next;
    if (goto !== "end" && !ids.includes(goto)) wrong.push(`${where}: unknown step “${goto}”`);
    return goto;
  };
  const role = (where: string, name: string): string => {
    if (!name || name === "none") return "";
    if (!(name in models)) wrong.push(`${where}: “${name}” is not in \`models\``);
    return name;
  };

  const read = steps.map((s, i): Step => {
    const id = ids[i];
    const next = ids[i + 1] ?? "end";
    const at = (k: string) => `step “${id}”, ${k}`;
    const g = obj(s.gate);
    let gate: Gate | null = null;

    if (g.type === "human") {
      const answers = Object.entries(obj(g.answers)).map(([k, v]) => {
        const a = answerOf(k, v);
        return { ...a, goto: target(at(k), a.goto, next) };
      });
      if (answers.length === 0) wrong.push(at("gate: no answers"));
      gate = { type: "human", shows: list(g.shows), question: str(g.question), answers };
    } else if (g.type === "automatic") {
      const ok = obj(g.on_success);
      const ko = obj(g.on_failure);
      const out = obj(g.on_attempts_exhausted);
      const success = { do: list(ok.do), goto: target(at("on_success"), str(ok.goto), next) };
      const choices = Array.isArray(out.choices)
        ? out.choices
        : Object.entries(obj(out.choices)).map(([k, v]) => ({ [k]: v }));
      const answers = (choices.length ? choices : ["accept-as-is", "retry", "abandon"]).map(
        (c): Answer => {
          if (typeof c !== "string") {
            const [name, v] = Object.entries(obj(c))[0] ?? ["", null];
            const a = answerOf(name, v);
            return { ...a, goto: target(at(name), a.goto, next) };
          }
          // Un nom seul : trois mots connus, et `<verbe>-<étape>`.
          const plain = { name: c, asks: "", optional: true, do: [] as string[] };
          if (c === "accept-as-is") return { ...plain, ...success };
          if (c === "abandon") return { ...plain, goto: "end" };
          if (c === "retry") return { ...plain, asks: "remarks", goto: id };
          const back = ids.find((x) => c.endsWith(`-${x}`));
          if (!back) wrong.push(at(`“${c}”: say where it goes, with \`goto\``));
          return { ...plain, asks: "remarks", goto: back ?? "end" };
        }
      );
      const by = role(at("gate.by"), str(g.by));
      if (!by) wrong.push(at("gate.by: an automatic gate needs a checker"));
      gate = {
        type: "automatic",
        by,
        success,
        failure: {
          goto: target(at("on_failure"), str(ko.goto), id),
          with: str(ko.with),
          max: Math.max(1, Number(ko.max_attempts) || 3),
        },
        exhausted: { shows: list(out.shows), answers },
      };
    } else if (s.gate) wrong.push(at("gate: `type` is `human` or `automatic`"));

    const folders = obj(raw.folders);
    const w = s.worktree === true ? {} : obj(s.worktree);
    const works = role(at("model"), str(s.model));
    if (!works && !gate) wrong.push(at("no model and no gate: nothing to do"));
    return {
      id,
      name: str(s.name) || id,
      role: works,
      worktree: s.worktree
        ? {
            folder: str(w.folder) || str(folders.worktree) || "worktrees/{task}",
            branch: str(w.branch) || "{task}",
            from: str(w.from) || "main",
            setup: list(w.setup),
            server: str(w.server),
          }
        : null,
      instructions: str(s.instructions),
      receives: list(s.receives),
      produces: Object.fromEntries(Object.entries(obj(s.produces)).map(([k, v]) => [k, str(v)])),
      gate,
      raw: s,
    };
  });

  if (wrong.length) throw new Error(wrong.join(" · "));
  const trigger = obj(raw.trigger);
  return {
    id: str(raw.id),
    name: str(raw.name) || str(raw.id),
    rules: str(raw.rules),
    from: trigger.from ? list(trigger.from) : ["human", "agent"],
    inputs: Object.entries(obj(trigger.inputs)).map(([name, v]) => ({
      name,
      required: obj(v).required === true,
      choices: list(obj(v).choices),
    })),
    task: str(trigger.task) || "{short-name}",
    models,
    folders: Object.fromEntries(Object.entries(obj(raw.folders)).map(([k, v]) => [k, str(v)])),
    steps: read,
  };
}

/** Les fichiers qu'une tâche garde : la version avec laquelle elle a démarré. */
export const textsOf = (p: Process): string[] =>
  [...new Set([p.rules, ...p.steps.map((s) => s.instructions)])].filter(Boolean);

const LEADING = new Set("a an the un une le la les l des du de".split(" "));
const LINKING = new Set("with who that which and in on for avec qui que et dans pour sur".split(" "));

/** « a bandit with a scar » donne `bandit`. Trois mots au plus. */
export function shortName(text: string): string {
  const words = text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[.,;:!?\n(]/)
    .map((s) => s.split(/[^a-z0-9]+/).filter(Boolean))
    .find((w) => w.length > 0) ?? [];
  while (words.length > 1 && LEADING.has(words[0])) words.shift();
  const stop = words.findIndex((w, i) => i > 0 && LINKING.has(w));
  return (stop < 0 ? words : words.slice(0, stop)).slice(0, 3).join("-").slice(0, 40) || "task";
}

/** Les entrées, vérifiées. Lève la première chose qui manque. */
export function checkInputs(p: Process, given: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of p.inputs) {
    const v = (given[i.name] ?? "").trim();
    if (!v && i.required) throw new Error(`“${i.name}” is required`);
    if (v && i.choices.length && !i.choices.includes(v)) {
      throw new Error(`“${i.name}”: ${v} is not one of ${i.choices.join(", ")}`);
    }
    if (v) out[i.name] = v;
  }
  return out;
}

export function taskName(p: Process, inputs: Record<string, string>): string {
  const first = p.inputs.find((i) => i.required && inputs[i.name]) ?? p.inputs.find((i) => inputs[i.name]);
  const short = shortName(first ? inputs[first.name] : p.id);
  return shortNameSafe(fill(p.task, { ...inputs, "short-name": short })) || short;
}
const shortNameSafe = (s: string) =>
  s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// ----------------------------------------------------------------- l'état

/**
 * `work` : l'agent de l'étape. `check` : le vérificateur. `gate` : l'humain
 * décide. `after` : les gestes d'après la porte. Les deux dernières sont des fins.
 */
export type Phase = "work" | "check" | "gate" | "after" | "done" | "stopped";
export type Role = "work" | "check" | "after";

export interface Feedback {
  from: string;
  /** La réponse choisie, ou `failed` quand c'est le vérificateur. */
  answer: string;
  text: string;
}

export interface Talk {
  id: string;
  step: string;
  role: Role;
  attempt: number;
  /** Ce qu'elle a rendu, une fois finie. */
  summary?: string;
}

export interface Run {
  format: 1;
  id: string;
  process: string;
  title: string;
  created: string;
  updated: string;
  inputs: Record<string, string>;
  /** Le dossier du process, et ses fichiers tels qu'au lancement. */
  dir: string;
  files: Record<string, string>;
  step: string;
  phase: Phase;
  /** Combien de fois de suite la porte de chaque étape a échoué. */
  fails: Record<string, number>;
  /** La porte attend l'humain parce que les tentatives sont épuisées. */
  exhausted?: boolean;
  after?: Move;
  feedback?: Feedback;
  outcome?: string;
  talks: Talk[];
  /** La conversation dont on attend la fin. */
  current?: string;
  /** Pourquoi rien n'avance, quand quelque chose cloche. */
  blocked?: string;
  worktree?: { folder: string; branch: string; ready: boolean; port?: number; server?: string };
  /** Qui l'a lancée. Absent : une tâche d'avant, donc un humain. */
  from?: "human" | "agent";
  /** Demandée à l'assistant vocal ou au chat : un humain l'a voulue, pas depuis l'écran. */
  voice?: boolean;
  /** La conversation dont l'agent l'a lancée : elle est prévenue de la fin. */
  asker?: { conversation: string; title: string };
  /** Elle l'a été. */
  told?: boolean;
}

export const stepOf = (p: Process, r: Run): Step => {
  const s = p.steps.find((x) => x.id === r.step);
  if (!s) throw new Error(`unknown step “${r.step}”`);
  return s;
};

export const over = (r: Run) => r.phase === "done" || r.phase === "stopped";
/** Ce qui attend l'humain d'abord, puis ce qui avance, puis le reste ; le plus récent en tête. */
export function inOrder(runs: Run[], asks: string[] = []): Run[] {
  const rank = (r: Run) => (over(r) ? 2 : needsHuman(r) || asks.includes(r.id) ? 0 : 1);
  return [...runs].sort((a, b) => rank(a) - rank(b) || b.updated.localeCompare(a.updated));
}
/** Elle avance toute seule : rien n'attend l'humain. */
export const moving = (r: Run) => !over(r) && !r.blocked && r.phase !== "gate";
/**
 * Ce qu'une tuile de la grille dit des tâches de process : la sienne si c'est
 * un onglet de process, celles que son agent a lancées si c'est une
 * conversation. Une conversation ne dit que le travail : l'attente se lit déjà
 * sur la tâche et sur l'icône Process.
 */
export function tileWork(
  tile: { id: string; kind: string; doc: string },
  runs: Run[],
  asks: string[]
): "busy" | "needs" | null {
  const works = (r: Run) => moving(r) && !asks.includes(r.id);
  if (tile.kind === "process") {
    const r = runs.find((x) => x.id === tile.doc);
    return !r || over(r) ? null : works(r) ? "busy" : "needs";
  }
  return runs.some((r) => r.asker?.conversation === tile.id && works(r)) ? "busy" : null;
}
export const attempt = (r: Run, step = r.step) => (r.fails[step] ?? 0) + 1;

/**
 * L'identifiant d'une conversation d'étape, et ce qu'il dit : son `p`, que
 * aucune autre conversation ne porte, et l'heure où elle est née.
 *
 * Ces conversations-là ne sont pas des onglets : elles vivent dans la vue de
 * leur tâche.
 */
export const talkId = (now: number, salt: string) => `p${now.toString(36)}${salt}`;
export const isTalk = (id: string) => /^p[0-9a-z]{9,12}$/.test(id);
export const bornAt = (id: string) => parseInt(id.slice(1, 9), 36);

/** Quand a commencé le dernier travail d'une étape. 0 : jamais. */
export function lastWork(r: Run, step: string): number {
  const mine = r.talks.filter((t) => t.step === step && t.role === "work");
  return mine.length ? bornAt(mine[mine.length - 1].id) : 0;
}

/**
 * Ce que la dernière tentative a écrit, et ce qui restait des précédentes.
 *
 * On ne jette pas les anciens en silence : l'agent a pu n'en refaire qu'une
 * partie. Ils sont à part, repliés.
 */
export function byAge<F extends { stamp: number }>(files: F[], since: number): { now: F[]; old: F[] } {
  return { now: files.filter((f) => f.stamp >= since), old: files.filter((f) => f.stamp < since) };
}

/**
 * Les étapes d'avant où l'on peut revenir maintenant, et par quelle réponse.
 *
 * C'est le process qui le permet, pas la vue : seulement à une porte, et
 * seulement si l'une de ses réponses y mène.
 */
export function waysBack(p: Process, r: Run): Record<string, string> {
  if (r.phase !== "gate" || r.blocked) return {};
  const rank = (id: string) => p.steps.findIndex((s) => s.id === id);
  const out: Record<string, string> = {};
  for (const a of answersOf(p, r).answers) {
    const to = rank(a.goto);
    if (to >= 0 && to < rank(r.step) && !(a.goto in out)) out[a.goto] = a.name;
  }
  return out;
}

/** L'humain a quelque chose à faire. */
export const needsHuman = (r: Run) => !over(r) && (r.phase === "gate" || !!r.blocked);

export function enter(p: Process, r: Run, goto: string, feedback?: Feedback): Run {
  const clean: Run = {
    ...r,
    feedback,
    after: undefined,
    exhausted: undefined,
    current: undefined,
    blocked: undefined,
  };
  if (goto === "end") return { ...clean, phase: "done", outcome: feedback?.answer };
  const step = p.steps.find((s) => s.id === goto)!;
  return { ...clean, step: goto, phase: step.role ? "work" : "gate" };
}

function pass(p: Process, r: Run, move: Move, feedback?: Feedback): Run {
  const fails = { ...r.fails, [r.step]: 0 };
  if (move.do.length === 0) return enter(p, { ...r, fails }, move.goto, feedback);
  return {
    ...r,
    fails,
    phase: "after",
    after: { do: move.do, goto: move.goto },
    feedback,
    exhausted: undefined,
    current: undefined,
    blocked: undefined,
  };
}

/** L'agent de l'étape a fini. */
export function worked(p: Process, r: Run): Run {
  const { gate } = stepOf(p, r);
  const idle = { ...r, current: undefined, blocked: undefined };
  if (gate) return { ...idle, phase: gate.type === "human" ? "gate" : "check" };
  const at = p.steps.findIndex((s) => s.id === r.step);
  return enter(p, idle, p.steps[at + 1]?.id ?? "end");
}

/** Le vérificateur a tranché. */
export function judged(p: Process, r: Run, passed: boolean, text: string): Run {
  const { gate } = stepOf(p, r);
  if (gate?.type !== "automatic") throw new Error("no automatic gate here");
  if (passed) return pass(p, r, gate.success);
  const fails = { ...r.fails, [r.step]: (r.fails[r.step] ?? 0) + 1 };
  const feedback = { from: r.step, answer: "failed", text };
  const next = { ...r, fails };
  if (fails[r.step] < gate.failure.max) return enter(p, next, gate.failure.goto, feedback);
  return { ...next, phase: "gate", exhausted: true, feedback, current: undefined, blocked: undefined };
}

export function answersOf(p: Process, r: Run): { shows: string[]; question: string; answers: Answer[] } {
  const { gate } = stepOf(p, r);
  if (gate?.type === "human") return gate;
  if (gate?.type === "automatic") return { ...gate.exhausted, question: "" };
  return { shows: [], question: "", answers: [] };
}

/** L'humain a répondu. Les compteurs repartent : c'est lui qui relance. */
export function answered(p: Process, r: Run, name: string, text: string): Run {
  if (r.phase !== "gate") throw new Error("nothing to answer");
  const a = answersOf(p, r).answers.find((x) => x.name === name);
  if (!a) throw new Error(`unknown answer “${name}”`);
  const said = text.trim();
  if (a.asks && !a.optional && !said) throw new Error(`“${name}” asks for: ${a.asks}`);
  // Accepter ou reprendre après des échecs : le rapport du vérificateur reste utile.
  const kept = r.exhausted && r.feedback?.text ? `Last check:\n${r.feedback.text}` : "";
  return pass(p, { ...r, fails: {} }, a, {
    from: r.step,
    answer: name,
    text: [said, kept].filter(Boolean).join("\n\n"),
  });
}

/** Les gestes d'après la porte sont faits. */
export function followed(p: Process, r: Run): Run {
  return enter(p, r, r.after?.goto ?? "end", r.feedback);
}

// ---------------------------------------------------------------- les chemins

function fill(text: string, vars: Record<string, string | undefined>): string {
  return text.replace(/\{([\w-]+)\}/g, (whole, k: string) => vars[k] ?? whole);
}

export function varsOf(place: Place, r: Run): Record<string, string | undefined> {
  return {
    ...r.inputs,
    task: r.id,
    run: `${place.runs}/${r.id}`,
    captures: `${place.captures}/${r.id}`,
    worktree: r.worktree?.folder ?? `${place.worktrees}/${r.id}`,
    code: r.worktree?.folder ?? place.main,
    "free-port": r.worktree?.port ? String(r.worktree.port) : undefined,
  };
}

export const fillFor = (text: string, place: Place, r: Run) => fill(text, varsOf(place, r));

/**
 * Les chemins qu'un texte de `produces` désigne.
 *
 * `a/x.png and x.md` en désigne deux, le second dans le dossier du premier.
 * Partent de la racine du projet ; `./` part du dossier du process.
 */
export function pathsOf(spec: string, place: Place, r: Run): string[] {
  let dir = "";
  return fillFor(spec, place, r)
    .split(/\s+and\s+/)
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw) => {
      let path = raw;
      if (raw.startsWith("./")) path = `${r.dir}/${raw.slice(2)}`;
      else if (!raw.includes("/")) path = dir + raw;
      else if (raw.startsWith("main/")) path = place.main + raw.slice(4);
      dir = path.slice(0, path.lastIndexOf("/") + 1);
      return path;
    });
}

/** Le motif que le disque comprend : `concept-{n}.png` devient `concept-*.png`. */
export const globOf = (path: string) => path.replace(/\{[\w-]+\}/g, "*");

export interface Ref {
  label: string;
  optional: boolean;
  /** Une valeur dite telle quelle : une entrée, ou un mot libre. */
  value?: string;
  paths: string[];
}

/** Ce que désigne une ligne de `receives` ou de `shows`. */
export function refOf(p: Process, r: Run, place: Place, line: string): Ref {
  const optional = line.endsWith("?");
  const label = optional ? line.slice(0, -1) : line;
  const [head, ...rest] = label.split(".");
  const name = rest.join(".");
  if (!label.includes("/")) {
    if (head === "trigger") return { label, optional, value: r.inputs[name] ?? "", paths: [] };
    const spec = p.steps.find((s) => s.id === head)?.produces[name];
    if (spec) return { label, optional, paths: pathsOf(spec, place, r) };
    if (name === "remarks" && p.steps.some((s) => s.id === head)) {
      return { label, optional, paths: [`${place.runs}/${r.id}/${head}/remarks.md`] };
    }
    return { label, optional, value: label, paths: [] };
  }
  return { label, optional, paths: pathsOf(label, place, r) };
}

/** Où écrire les mots de l'humain, pour l'étape qu'il vient de juger. */
export const remarksPath = (p: Process, r: Run, place: Place) =>
  refOf(p, r, place, `${r.step}.remarks`).paths[0];

// -------------------------------------------------------------- les consignes

export interface Told {
  root: string;
  place: Place;
  /** Le dossier où l'agent est lancé, relatif à la racine. */
  cwd: string;
  /** Les motifs dont au moins un fichier existe. */
  found: ReadonlySet<string>;
  language: string;
}

const LAST = (shape: string, language: string) =>
  `## How to finish

You are one step of an automated process: nobody reads this conversation while you work. Do not submit a plan and do not ask for approval; decide, and report your choices.

End your very last message with this block, and write it only once everything is finished, background commands included:

\`\`\`json
${shape}
\`\`\`

\`summary\`: a few sentences for the human, in ${language}. If you cannot finish without the human, use \`"done": false\` and say in \`summary\` exactly what you need.`;

export function promptFor(p: Process, r: Run, role: Role, told: Told): string {
  const step = stepOf(p, r);
  const { place, root } = told;
  const abs = (path: string) => `${root.replace(/\\/g, "/").replace(/\/$/, "")}/${path}`;
  const has = (ref: Ref) => ref.paths.some((x) => told.found.has(globOf(x)));
  const show = (line: string) => {
    const ref = refOf(p, r, place, line);
    if (ref.value !== undefined) {
      if (!ref.value) return null;
      return ref.value === ref.label ? `- ${ref.label}` : `- **${ref.label}**: ${ref.value}`;
    }
    if (ref.optional && !has(ref)) return null;
    const paths = ref.paths.map((x) => `${abs(x)}${told.found.has(globOf(x)) ? "" : " (missing)"}`);
    return `- **${ref.label}**: ${paths.join(" ; ")}`;
  };
  const lines = (from: string[]) => from.map(show).filter((l): l is string => !!l);
  const { gate } = step;
  const report = gate?.type === "automatic" ? gate.failure.with : "";
  const outputs = Object.entries(step.produces).map(([name, spec]) => {
    const mine = report !== `${step.id}.${name}`;
    const who = mine ? "" : role === "check" ? " (yours to write)" : " (written by the checker, not by you)";
    return `- **${name}**: ${pathsOf(spec, place, r).map(abs).join(" ; ")}${who}`;
  });

  const out: string[] = [];
  const add = (title: string, body: string | string[]) => {
    const text = Array.isArray(body) ? body.join("\n") : body;
    if (text.trim()) out.push(`## ${title}\n\n${text.trim()}`);
  };

  const intro = {
    work: `You do the step “${step.name}” of the process “${p.name}”, for the task “${r.id}” (attempt ${attempt(r)}).`,
    check: `You are the checker of the step “${step.name}” of the process “${p.name}”, for the task “${r.id}”. Someone else did the work. Judge it against every check of the step; do not fix anything, and change no file except your own report.`,
    after: `The step “${step.name}” of the process “${p.name}” is over for the task “${r.id}”, and its gate has been passed. You only do what comes after the gate, in this order: ${(r.after?.do ?? []).join(", ")}. The section “After the gate” of the instructions says what each one means. Do nothing else.`,
  }[role];
  out.push(intro);

  add("Where", [
    `- Paths in these instructions start from ${abs("")}, except those starting with ./, which start from ${abs(r.dir)}.`,
    `- You are launched in ${abs(told.cwd)}.`,
    ...(r.worktree
      ? [
          `- Worktree of this task: ${abs(r.worktree.folder)}, branch \`${r.worktree.branch}\`.${role === "after" ? "" : " Change code only there."}`,
          ...(r.worktree.port && role !== "after"
            ? [
                `- Its own port is ${r.worktree.port}. Never use another task's port${place.ports.avoid.length ? `, nor ${place.ports.avoid.join(", ")}` : ""}.`,
                ...(r.worktree.server
                  ? [`- Its server is already started by Better Vibes, at http://localhost:${r.worktree.port}. Do not start or stop it.`]
                  : []),
              ]
            : []),
        ]
      : []),
    ...(place.human ? [`- The human is ${place.human}.`] : []),
  ]);

  if (r.feedback) {
    const f = r.feedback;
    add(
      f.answer === "failed" ? `The checker refused “${f.from}”` : `The human answered “${f.answer}” to “${f.from}”`,
      [
        f.text,
        ...(f.answer === "failed" && report && f.from === step.id && role === "work"
          ? lines([report]).map((l) => `\nEvidence:\n${l}`)
          : []),
      ]
    );
  }

  add("Inputs", lines([...new Set([...p.inputs.map((i) => `trigger.${i.name}?`), ...step.receives])]));
  add(role === "work" ? "What you must produce" : "What the step produced", outputs);
  if (role === "check" && report) {
    const where = refOf(p, r, place, report);
    if (where.paths.length) add("Your report", `Write your report and its evidence in ${where.paths.map(abs).join(" ; ")}.`);
  }
  add("Definition of the step", `\`\`\`yaml\n${stringify(step.raw).trim()}\n\`\`\``);
  if (r.files[step.instructions]) add(`Instructions (${step.instructions})`, r.files[step.instructions]);
  if (r.files[p.rules]) add(`Rules (${p.rules})`, r.files[p.rules]);
  out.push(
    LAST(
      role === "check"
        ? '{"done": true, "passed": false, "failed": ["name of each failed check"], "summary": "…"}'
        : '{"done": true, "summary": "…"}',
      told.language
    )
  );
  return out.join("\n\n");
}

export interface Report {
  done: boolean;
  passed?: boolean;
  failed: string[];
  summary: string;
}

/** Le dernier bloc JSON d'un tour, ou `null` : l'agent n'a pas dit qu'il a fini. */
export function reportOf(text: string, role: Role): Report | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]);
  for (const b of blocks.reverse()) {
    try {
      const v = obj(JSON.parse(b));
      if (typeof v.done !== "boolean") continue;
      if (role === "check" && v.done && typeof v.passed !== "boolean") continue;
      return {
        done: v.done,
        passed: typeof v.passed === "boolean" ? v.passed : undefined,
        failed: list(v.failed),
        summary: str(v.summary),
      };
    } catch {
      /* pas du JSON : un exemple de code, on regarde le précédent */
    }
  }
  return null;
}
