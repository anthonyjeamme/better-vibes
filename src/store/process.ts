import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { errorText } from "../agentIpc";
import { ipc } from "../ipc";
import { locale, translate } from "../i18n";
import {
  answered,
  attempt,
  checkInputs,
  isTalk,
  enter,
  fillFor,
  followed,
  globOf,
  judged,
  over,
  pathsOf,
  processesDir,
  promptFor,
  readPlace,
  readProcess,
  refOf,
  remarksPath,
  reportOf,
  stepOf,
  talkId,
  taskName,
  textsOf,
  worked,
  type Place,
  type Process,
  type Role,
  type Run,
} from "../lib/process";
import { peek, streamOf } from "./agentStream";

/**
 * **Le moteur des process.** Il regarde la phase d'une tâche et fait ce qu'elle
 * demande : préparer un worktree, ouvrir une conversation, attendre sa fin.
 * Ce qui vient ensuite se décide dans `lib/process.ts`, pas ici.
 *
 * Il tourne dans l'atelier (`components/ProcessEngine`), comme les tâches et
 * pour la même raison : c'est là que vivent les agents. Fenêtre fermée, la
 * conversation en cours finit son tour ; la suite part à la réouverture.
 *
 * L'état est sur le disque du poste, `<runs>/<tâche>/state.json`, écrit avant
 * chaque geste : il fait foi au redémarrage.
 */

export interface Listed {
  dir: string;
  process: Process | null;
  /** Pourquoi il ne se lit pas. */
  error: string;
  text: string;
}

export interface View {
  loaded: boolean;
  processes: Listed[];
  /** Le dossier où ils ont été cherchés. */
  where: string;
  runs: Run[];
  error: string;
}

export interface Found {
  path: string;
  stamp: number;
}

const NOTHING: View = { loaded: false, processes: [], where: "", runs: [], error: "" };
const views = new Map<string, View>();
const listeners = new Set<() => void>();

function set(projectId: string, patch: Partial<View>) {
  views.set(projectId, { ...(views.get(projectId) ?? NOTHING), ...patch });
  listeners.forEach((l) => l());
}

export function useProcesses(projectId: string): View {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => views.get(projectId) ?? NOTHING
  );
}

// ----------------------------------------------------------------- le disque

export const readText = (projectId: string, path: string) =>
  invoke<string | null>("process_read", { projectId, path });
const writeText = (projectId: string, path: string, text: string) =>
  invoke<void>("process_write", { projectId, path, text });
const dirs = (projectId: string, path: string) =>
  invoke<string[]>("process_dirs", { projectId, path });
/** Les fichiers de chaque chemin, dans l'ordre demandé. */
export const filesOf = (projectId: string, paths: string[]) =>
  invoke<Found[][]>("process_files", { projectId, patterns: paths.map(globOf) });

export const placeOf = async (projectId: string): Promise<Place> =>
  readPlace(await readText(projectId, ".better-vibes/workspace.yaml"));

const find = (projectId: string, id: string) =>
  (views.get(projectId) ?? NOTHING).runs.find((r) => r.id === id);

/** La tâche à qui appartient une conversation d'étape. */
export const runOfTalk = (projectId: string, talk: string) =>
  (views.get(projectId) ?? NOTHING).runs.find((r) => r.talks.some((t) => t.id === talk))?.id;

/** Une écriture à la fois : deux états partis ensemble arriveraient dans le désordre. */
let writing: Promise<unknown> = Promise.resolve();

async function save(projectId: string, place: Place, run: Run): Promise<Run> {
  const next = { ...run, updated: new Date().toISOString() };
  const runs = (views.get(projectId) ?? NOTHING).runs;
  set(projectId, {
    runs: runs.some((r) => r.id === run.id)
      ? runs.map((r) => (r.id === run.id ? next : r))
      : [next, ...runs],
  });
  const turn = writing.then(() =>
    writeText(projectId, `${place.runs}/${run.id}/state.json`, JSON.stringify(next, null, 2))
  );
  writing = turn.catch(() => {});
  await turn;
  return next;
}

/** Le process d'une tâche : la version de son lancement, les réglages du poste d'aujourd'hui. */
export function processOf(run: Run, place: Place): Process {
  return readProcess(run.files["process.yaml"], place.overrides[run.process]);
}

/** Relit la liste des process — à l'ouverture de l'onglet, ils ont pu changer. */
export async function reloadProcesses(projectId: string): Promise<void> {
  try {
    const place = await placeOf(projectId);
    const where = processesDir(
      place.main,
      await readText(projectId, `${place.main}/.better-vibes/repo.yaml`)
    );
    const processes: Listed[] = [];
    for (const name of await dirs(projectId, where)) {
      const dir = `${where}/${name}`;
      const text = await readText(projectId, `${dir}/process.yaml`);
      if (text === null) continue;
      try {
        // L'identifiant d'abord : c'est lui qui désigne les réglages du poste.
        const id = readProcess(text).id;
        processes.push({ dir, text, process: readProcess(text, place.overrides[id]), error: "" });
      } catch (e) {
        processes.push({ dir, text, process: null, error: errorText(e) });
      }
    }
    set(projectId, { processes, where, error: "" });
  } catch (e) {
    set(projectId, { error: errorText(e) });
  }
}

/** Relit les tâches et reprend celles qui avançaient. À l'ouverture de l'atelier. */
export async function openProcesses(projectId: string): Promise<void> {
  await reloadProcesses(projectId);
  try {
    const place = await placeOf(projectId);
    const runs: Run[] = [];
    for (const name of await dirs(projectId, place.runs)) {
      const raw = await readText(projectId, `${place.runs}/${name}/state.json`);
      if (!raw) continue;
      try {
        const run = JSON.parse(raw) as Run;
        // Le dossier fait l'identité : un état recopié ailleurs n'écrase rien.
        if (run.format === 1 && run.id === name) runs.push(run);
      } catch (e) {
        console.error(`[process] ${name}/state.json`, e);
      }
    }
    // Ce que cette fenêtre est en train de mener est plus frais que le disque.
    const mine = (views.get(projectId) ?? NOTHING).runs.filter((r) => driving.has(`${projectId}/${r.id}`));
    const all = runs.map((r) => mine.find((m) => m.id === r.id) ?? r);
    all.sort((a, b) => b.created.localeCompare(a.created));
    set(projectId, { loaded: true, runs: all });
    // Celles que personne n'attend plus : la version d'avant en faisait des
    // onglets, et une coupure peut en laisser une.
    const live = new Set(all.map((r) => r.current));
    const listed = await invoke<{ id: string }[]>("conversations_list", { projectId });
    const left = listed.map((c) => c.id).filter((c) => isTalk(c) && !live.has(c));
    if (mine.length === 0) await shelve(projectId, left);
    for (const r of all) if (!mine.includes(r)) void resume(projectId, place, r).catch(console.error);
  } catch (e) {
    set(projectId, { loaded: true, error: errorText(e) });
  }
}

/**
 * La conversation a pu finir pendant que personne ne regardait : son dernier
 * message le dit. Sinon elle tourne encore, ou elle a été coupée.
 */
async function resume(projectId: string, place: Place, run: Run): Promise<void> {
  if (over(run) || run.blocked) return;
  if (!run.current) {
    // Coupée entre deux conversations. On ne relance rien tout seul.
    if (run.phase !== "gate") {
      await save(projectId, place, { ...run, blocked: translate("process.interrupted") });
    }
    return;
  }
  const talk = run.current;
  if (peek(talk).inFlight > 0) return;
  await streamOf(talk).start(projectId);
  const turning = await invoke<Record<string, number>>("agent_turning");
  if ((turning[talk] ?? 0) > 0 || peek(talk).inFlight > 0) return;
  const { entries } = peek(talk);
  const from = entries.map((e) => e.kind).lastIndexOf("user");
  const text = entries
    .slice(from + 1)
    .map((e) => (e.kind === "agent" ? e.text : ""))
    .join("\n");
  await settled(projectId, run.id, talk, text);
}

// ------------------------------------------------------------------ lancer

/**
 * **Démarrer un process.** Le seul chemin : le formulaire passe par ici, et
 * l'outil MCP à venir devra faire de même, avec `from: "agent"`.
 *
 * Rend la tâche dès qu'elle existe ; sa première étape part derrière.
 */
export async function startProcess(
  projectId: string,
  processId: string,
  given: Record<string, string>,
  opts: { from?: "human" | "agent" } = {}
): Promise<Run> {
  await reloadProcesses(projectId);
  const listed = (views.get(projectId) ?? NOTHING).processes.find((l) => l.process?.id === processId);
  if (!listed?.process) throw new Error(`unknown process “${processId}”`);
  const p = listed.process;
  const from = opts.from ?? "human";
  if (!p.from.includes(from)) throw new Error(`“${processId}” cannot be started by: ${from}`);
  const inputs = checkInputs(p, given);

  const files: Record<string, string> = { "process.yaml": listed.text };
  for (const path of textsOf(p)) {
    const text = await readText(projectId, `${listed.dir}/${path.replace(/^\.\//, "")}`);
    if (text === null) throw new Error(`${listed.dir}: ${path} is missing`);
    files[path] = text;
  }

  const place = await placeOf(projectId);
  const id = await invoke<string>("process_claim", {
    projectId,
    runs: place.runs,
    repo: place.main,
    worktrees: place.worktrees,
    name: taskName(p, inputs),
  });
  const fresh: Run = {
    format: 1,
    id,
    process: p.id,
    title: `${p.name} · ${id}`,
    created: new Date().toISOString(),
    updated: "",
    inputs,
    dir: listed.dir,
    files,
    step: p.steps[0].id,
    phase: "work",
    fails: {},
    talks: [],
  };
  const run = await save(projectId, place, enter(p, fresh, p.steps[0].id));
  void drive(projectId, id);
  return run;
}

// ----------------------------------------------------------------- avancer

/** Les tâches dont un lancement est en route, en `projet/tâche`. */
const driving = new Set<string>();

/** Fait ce que la phase demande, s'il y a quelque chose à faire. */
async function drive(projectId: string, id: string): Promise<void> {
  const key = `${projectId}/${id}`;
  const run = find(projectId, id);
  if (!run || driving.has(key) || run.current || run.blocked) return;
  if (run.phase !== "work" && run.phase !== "check" && run.phase !== "after") return;
  driving.add(key);
  try {
    await launch(projectId, id, run.phase);
  } catch (e) {
    const now = find(projectId, id);
    if (now && !over(now)) {
      await save(projectId, await placeOf(projectId), {
        ...now,
        current: undefined,
        blocked: errorText(e),
      }).catch(console.error);
    }
  } finally {
    driving.delete(key);
  }
}

const freshId = () => talkId(Date.now(), Math.random().toString(36).slice(2, 6).padEnd(4, "0"));

async function launch(projectId: string, id: string, role: Role): Promise<void> {
  const place = await placeOf(projectId);
  let run = find(projectId, id)!;
  const p = processOf(run, place);
  const step = stepOf(p, run);
  /** L'humain a arrêté la tâche pendant qu'on préparait. */
  const gone = () => {
    const now = find(projectId, id);
    return !now || over(now);
  };

  if (step.worktree && role !== "after") {
    run = await prepare(projectId, place, p, run, gone);
    if (gone()) return;
  }
  // Après la porte, on peut retirer le worktree : sous Windows, un dossier où
  // vit encore un processus ne s'efface pas.
  if (role === "after" && run.worktree) await clear(projectId, run);

  // Le vérificateur juge là où le travail a été fait ; les gestes d'après la
  // porte partent de la racine.
  const cwd = step.worktree && role !== "after" ? run.worktree!.folder : "";
  const lines = [...step.receives, ...(step.gate?.type === "automatic" ? [step.gate.failure.with] : [])];
  const paths = [
    ...lines.filter(Boolean).flatMap((l) => refOf(p, run, place, l).paths),
    ...Object.values(step.produces).flatMap((s) => pathsOf(s, place, run)),
  ];
  const got = await filesOf(projectId, paths);
  const project = await ipc.getProject(projectId);
  if (!project) throw new Error("unknown project");
  const text = promptFor(p, run, role, {
    root: project.path,
    place,
    cwd,
    found: new Set(paths.filter((_, i) => got[i].length > 0).map(globOf)),
    language: locale() === "fr" ? "French" : "English",
  });

  const talk = freshId();
  const title = `${run.id} · ${role === "work" ? step.name : translate(`process.role.${role}`, { step: step.name })}`;
  const who = role === "check" && step.gate?.type === "automatic" ? step.gate.by : step.role;
  const model = p.models[who];

  // Le dossier et le modèle avant l'onglet : dès qu'il existe, il démarre
  // l'agent, et ce serait à la racine avec le modèle par défaut.
  if (cwd) await invoke("agent_set_dir", { projectId, conversation: talk, dir: cwd });
  if (model) {
    await invoke("agent_set_config", { projectId, conversation: talk, configId: "model", value: model });
  }
  const stream = streamOf(talk);
  await stream.start(projectId);
  if (gone()) {
    await stream.stop();
    return;
  }

  // Écrit **avant** l'envoi : coupé juste après, on sait quel fil relire.
  await save(projectId, place, {
    ...find(projectId, id)!,
    current: talk,
    talks: [...run.talks, { id: talk, step: step.id, role, attempt: attempt(run) }],
  });
  // Dans la liste le temps qu'elle travaille : c'est par là que le téléphone la
  // voit et peut lui répondre. Au PC elle n'est pas un onglet (`isTalk`), la
  // vue de la tâche la montre. Finie, elle est rangée — voir `shelve`.
  await invoke("conversation_create", {
    projectId,
    id: talk,
    title,
    after: null,
    pane: null,
    pending: false,
  });
  await emit("conversations://changed", { projectId });
  await stream.prompt(text, { echoText: title });
}

/** Le worktree, son installation, son port et son serveur. Reprend ce qui existe. */
async function prepare(
  projectId: string,
  place: Place,
  p: Process,
  from: Run,
  gone: () => boolean
): Promise<Run> {
  const want = stepOf(p, from).worktree!;
  const folder = fillFor(want.folder, place, from);
  const branch = fillFor(want.branch, place, from);
  const born = await invoke<boolean>("process_worktree", {
    projectId,
    repo: place.main,
    folder,
    branch,
    from: want.from,
  });
  const keep = from.worktree?.folder === folder && !born ? from.worktree : undefined;
  let tree = keep ?? { folder, branch, ready: false };
  const put = async () => save(projectId, place, { ...find(projectId, from.id)!, worktree: tree });
  let run = await put();

  if (!tree.ready) {
    for (const command of want.setup) {
      if (gone()) return run;
      const r = await invoke<{ finished: boolean; code: number | null }>("run_start", {
        projectId,
        name: `${from.id} · ${command}`,
        command: fillFor(command, place, run),
        dir: folder,
        wait: true,
      });
      if (!r.finished) throw new Error(translate("process.setupSlow", { command }));
      if (r.code !== 0) throw new Error(translate("process.setupFailed", { command, code: String(r.code) }));
    }
    tree = { ...tree, ready: true };
    run = await put();
  }

  const alive =
    !!tree.server &&
    (await invoke<{ id: string; running: boolean }[]>("runs_list", { projectId })).some(
      (r) => r.id === tree.server && r.running
    );
  if (!alive && (want.server || !tree.port) && !gone()) {
    const taken = (views.get(projectId) ?? NOTHING).runs
      .filter((r) => r.id !== from.id && !over(r))
      .flatMap((r) => (r.worktree?.port ? [r.worktree.port] : []));
    const { from: first, to: last, avoid } = place.ports;
    tree = {
      ...tree,
      server: undefined,
      port: await invoke<number>("process_port", { from: first, to: last, avoid: [...avoid, ...taken] }),
    };
    run = await put();
    if (want.server) {
      const r = await invoke<{ id: string }>("run_start", {
        projectId,
        name: `${from.id} · ${tree.port}`,
        command: fillFor(want.server, place, run),
        dir: folder,
        wait: false,
      });
      tree = { ...tree, server: r.id };
      run = await put();
    }
  }
  return run;
}

/**
 * Une conversation d'étape a fini : son agent s'arrête et elle quitte la liste.
 * Son déroulé reste sur le disque, la vue de la tâche le relit de là.
 */
async function shelve(projectId: string, ids: string[]): Promise<void> {
  for (const id of ids) {
    await invoke("agent_stop", { projectId, conversation: id }).catch(() => {});
    await invoke("conversation_archive", { projectId, id }).catch(() => {});
  }
  if (ids.length > 0) await emit("conversations://changed", { projectId });
}

/** Plus aucun processus à nous dans le worktree : ni serveur, ni agent. */
async function clear(projectId: string, run: Run): Promise<void> {
  if (run.worktree?.server) {
    await invoke("service_stop", { projectId, serviceId: run.worktree.server }).catch(() => {});
  }
  for (const t of run.talks) {
    if (t.role !== "after") {
      await invoke("agent_stop", { projectId, conversation: t.id }).catch(() => {});
    }
  }
}

/**
 * Un tour vient de finir dans la conversation qu'on attend.
 *
 * Seul le bloc de fin fait avancer : un agent qui s'arrête pour poser une
 * question a fini son tour, pas son étape. L'humain lui répond dans sa
 * conversation, et le tour suivant repasse par ici.
 */
export async function settled(projectId: string, id: string, talk: string, text: string): Promise<void> {
  const key = `${projectId}/${id}#${talk}`;
  if (find(projectId, id)?.current !== talk || driving.has(key)) return;
  driving.add(key);
  try {
    const place = await placeOf(projectId);
    const run = find(projectId, id);
    if (!run || run.current !== talk || over(run)) return;
    const role = run.talks.find((t) => t.id === talk)?.role ?? "work";
    const report = reportOf(text, role);
    if (!report) {
      const last = peek(talk).entries[peek(talk).entries.length - 1];
      const why = last?.kind === "error" ? last.text : translate("process.noReport");
      await save(projectId, place, { ...run, blocked: why });
      return;
    }
    if (!report.done) {
      await save(projectId, place, { ...run, blocked: report.summary || translate("process.noReport") });
      return;
    }

    const p = processOf(run, place);
    const told: Run = {
      ...run,
      talks: run.talks.map((t) => (t.id === talk ? { ...t, summary: report.summary } : t)),
    };
    let next: Run;
    if (role === "check") {
      const failed = report.failed.map((f) => `- ${f}`).join("\n");
      const said = [failed, report.summary].filter(Boolean).join("\n\n");
      await writeText(
        projectId,
        `${place.runs}/${id}/${run.step}/verdict-${attempt(run)}.md`,
        `# ${report.passed ? "Passed" : "Failed"}\n\n${said}\n`
      );
      next = judged(p, told, report.passed === true, said);
    } else if (role === "after") {
      next = followed(p, told);
      // Retiré par ces gestes : la prochaine étape qui en veut un repart de neuf.
      if (told.worktree) {
        const [git] = await filesOf(projectId, [`${told.worktree.folder}/.git`]);
        if (git.length === 0) next = { ...next, worktree: undefined };
      }
    } else next = worked(p, told);
    // Arrêtée pendant qu'on écrivait : l'arrêt gagne.
    const now = find(projectId, id);
    if (!now || over(now)) return;
    if (next.phase === "done") await clear(projectId, next);
    await save(projectId, place, next);
    await shelve(projectId, [talk]);
  } catch (e) {
    const now = find(projectId, id);
    if (now && !over(now)) {
      await save(projectId, await placeOf(projectId), { ...now, blocked: errorText(e) }).catch(console.error);
    }
    return;
  } finally {
    driving.delete(key);
  }
  void drive(projectId, id);
}

// ------------------------------------------------------- les gestes de l'humain

/** Répondre à une porte. */
export async function answerGate(projectId: string, id: string, name: string, text: string): Promise<void> {
  const place = await placeOf(projectId);
  const run = find(projectId, id);
  if (!run) return;
  const p = processOf(run, place);
  const next = answered(p, run, name, text);
  if (text.trim()) await writeText(projectId, remarksPath(p, run, place), `${name}\n\n${text.trim()}\n`);
  // Deux clics de suite : le premier a déjà répondu.
  if (find(projectId, id) !== run) return;
  if (next.phase === "done") await clear(projectId, next);
  await save(projectId, place, next);
  void drive(projectId, id);
}

/** Refaire ce que l'étape en était à faire, dans une conversation neuve. */
export async function retryRun(projectId: string, id: string): Promise<void> {
  const place = await placeOf(projectId);
  const run = find(projectId, id);
  if (!run || over(run) || run.phase === "gate" || driving.has(`${projectId}/${id}`)) return;
  await save(projectId, place, { ...run, blocked: undefined, current: undefined });
  if (run.current) await shelve(projectId, [run.current]);
  void drive(projectId, id);
}

/** L'agent s'est arrêté sans dire qu'il avait fini : on le lui demande. */
export async function nudgeRun(projectId: string, id: string): Promise<void> {
  const run = find(projectId, id);
  if (!run?.blocked || !run.current || peek(run.current).inFlight > 0) return;
  const stream = streamOf(run.current);
  await stream.start(projectId);
  await save(projectId, await placeOf(projectId), { ...run, blocked: undefined });
  await stream.prompt(
    "Continue until the step is finished, then end your message with the JSON block described in “How to finish”."
  );
}

/** Tout arrêter. Ce qui est écrit reste, worktree compris. */
export async function stopRun(projectId: string, id: string): Promise<void> {
  const place = await placeOf(projectId);
  const run = find(projectId, id);
  if (!run || over(run)) return;
  const next = await save(projectId, place, { ...run, phase: "stopped", current: undefined, blocked: undefined });
  await clear(projectId, next);
  if (run.current) await shelve(projectId, [run.current]);
}
