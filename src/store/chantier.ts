import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { errorText } from "../agentIpc";
import { translate } from "../i18n";
import {
  briefFor,
  chiefId,
  promptFor,
  running,
  type Chantier,
  type Seen,
  type Sub,
} from "../lib/chantier";
import { needsHuman, over, shortName, stepOf } from "../lib/process";
import { peek, streamOf, type Entry } from "./agentStream";
import { dirsOf, HOLDER, loadedView, placeOf, processOf, readText, sleep, underLease, writeText } from "./process";

/**
 * **Les chantiers d'un projet**, un dossier chacun à côté des tâches de process :
 * `<chantiers>/<id>/state.json`.
 *
 * Le disque fait foi. Chaque geste relit l'état sous bail, le change et le
 * réécrit : la page qui montre un chantier et celle qui sert les outils de son
 * chef ne sont pas forcément la même.
 */

interface View {
  loaded: boolean;
  list: Chantier[];
  error: string;
}

const NOTHING: View = { loaded: false, list: [], error: "" };
const views = new Map<string, View>();
const listeners = new Set<() => void>();

function set(projectId: string, patch: Partial<View>) {
  views.set(projectId, { ...(views.get(projectId) ?? NOTHING), ...patch });
  listeners.forEach((l) => l());
}

export function useChantiers(projectId: string): View {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => views.get(projectId) ?? NOTHING
  );
}

/** Garde le plus frais des deux : un événement peut arriver après une relecture. */
function take(projectId: string, c: Chantier) {
  const { list } = views.get(projectId) ?? NOTHING;
  const mine = list.find((x) => x.id === c.id);
  if (mine && mine.updated >= c.updated) return;
  set(projectId, { list: mine ? list.map((x) => (x === mine ? c : x)) : [c, ...list] });
}

// ----------------------------------------------------------------- le disque

const fileOf = async (projectId: string, id: string) => `${(await placeOf(projectId)).chantiers}/${id}/state.json`;

async function read(projectId: string, id: string): Promise<Chantier | null> {
  const raw = await readText(projectId, await fileOf(projectId, id));
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Chantier;
    return c.format === 1 && c.id === id ? c : null;
  } catch (e) {
    // Un fichier abîmé ne cache pas les autres chantiers.
    console.error(`[chantier] ${id}/state.json`, e);
    return null;
  }
}

async function readAll(projectId: string): Promise<Chantier[]> {
  const out: Chantier[] = [];
  for (const id of await dirsOf(projectId, (await placeOf(projectId)).chantiers)) {
    const c = await read(projectId, id);
    if (c) out.push(c);
  }
  return out.sort((a, b) => b.created.localeCompare(a.created));
}

async function save(projectId: string, c: Chantier): Promise<Chantier> {
  // Toujours plus tard que l'état d'avant : c'est la date qui départage.
  const at = Math.max(Date.now(), (Date.parse(c.updated) || 0) + 1);
  const next = { ...c, updated: new Date(at).toISOString() };
  await writeText(projectId, await fileOf(projectId, c.id), JSON.stringify(next, null, 2));
  take(projectId, next);
  await emit("chantiers://changed", { projectId, chantier: next, from: HOLDER });
  return next;
}

/** Relit, change, réécrit. `null` : rien à changer. */
export function change(
  projectId: string,
  id: string,
  what: (c: Chantier) => Chantier | null
): Promise<Chantier> {
  return underLease(`chantier/${projectId}/${id}`, async () => {
    const c = await read(projectId, id);
    if (!c) throw new Error(`Pas de chantier « ${id} » dans ce projet.`);
    const next = what(c);
    return next ? save(projectId, next) : c;
  });
}

let hearing = false;
function hear() {
  if (hearing) return;
  hearing = true;
  void listen<{ projectId: string; chantier: Chantier; from: string }>("chantiers://changed", (e) => {
    if (e.payload.from !== HOLDER) take(e.payload.projectId, e.payload.chantier);
  });
}

/** À l'ouverture du projet : relire, et reprendre les tours laissés en route. */
export async function openChantiers(projectId: string): Promise<void> {
  hear();
  try {
    const list = await readAll(projectId);
    for (const c of list) take(projectId, c);
    set(projectId, { loaded: true, error: "" });
    for (const c of list) void resume(projectId, c).catch(console.error);
  } catch (e) {
    set(projectId, { loaded: true, error: errorText(e) });
  }
}

export async function createChantier(projectId: string, title: string, goal: string): Promise<Chantier> {
  const place = await placeOf(projectId);
  const id = await invoke<string>("process_claim", {
    projectId,
    runs: place.chantiers,
    repo: place.main,
    worktrees: place.worktrees,
    name: shortName(title),
  });
  return save(projectId, {
    format: 1,
    id,
    title: title.trim(),
    created: new Date().toISOString(),
    updated: "",
    sheet: { goal: goal.trim(), state: "", decisions: [] },
    subs: [],
    turns: [],
  });
}

// ------------------------------------------------------------ les sous-tâches

/** Ce qu'a dit l'agent depuis le dernier message, et si ça s'est mal fini. */
export function lastWords(entries: Entry[]): { text: string; error: string } {
  const from = entries.map((e) => e.kind).lastIndexOf("user");
  const since = entries.slice(from + 1);
  const last = since[since.length - 1];
  const texts = since.flatMap((e) => (e.kind === "agent" && e.text.trim() ? [e.text.trim()] : []));
  return { text: texts[texts.length - 1] ?? "", error: last?.kind === "error" ? last.text : "" };
}

/** Le déroulé d'une conversation : celui qu'on suit, sinon celui du disque. */
export async function entriesOf(projectId: string, conversation: string): Promise<Entry[]> {
  const { entries } = peek(conversation);
  if (entries.length) return entries;
  return invoke<Entry[]>("transcript_read", { projectId, conversation }).catch(() => []);
}

/** Où en sont les sous-tâches. Rien n'est retenu : l'état se relit à chaque fois. */
export async function look(projectId: string, subs: Sub[]): Promise<Record<string, Seen>> {
  const out: Record<string, Seen> = {};
  const talks = subs.filter((s) => s.kind === "conversation");
  if (talks.length) {
    const [open, turning] = await Promise.all([
      invoke<{ id: string }[]>("conversations_list", { projectId }),
      invoke<Record<string, number>>("agent_turning"),
    ]);
    const here = new Set(open.map((c) => c.id));
    for (const { id } of talks) {
      const s = peek(id);
      const { text, error } = lastWords(await entriesOf(projectId, id));
      if (!here.has(id)) out[id] = { state: "done", line: text };
      else if (s.permission || s.elicitation || s.ask) out[id] = { state: "needs", line: text };
      else if (s.inFlight > 0 || (turning[id] ?? 0) > 0) out[id] = { state: "working", line: text };
      else if (error) out[id] = { state: "failed", line: error };
      // Ouverte à l'instant : son agent démarre, il n'a pas encore son tour.
      else if (!text && s.status === "starting") out[id] = { state: "working", line: "" };
      else out[id] = { state: "ready", line: text };
    }
  }
  if (talks.length < subs.length) {
    const { runs } = await loadedView(projectId);
    const place = await placeOf(projectId);
    for (const { id } of subs.filter((s) => s.kind === "process")) {
      const run = runs.find((r) => r.id === id);
      if (!run) out[id] = { state: "done", line: "" };
      else {
        let step = run.step;
        try {
          step = stepOf(processOf(run, place), run).name;
        } catch {
          // Un process devenu illisible : l'identifiant de l'étape suffit.
        }
        const last = [...run.talks].reverse().find((k) => k.summary)?.summary ?? "";
        out[id] = {
          state: over(run) ? "done" : needsHuman(run) ? "needs" : "working",
          line: over(run) ? last : run.blocked || step,
        };
      }
    }
  }
  return out;
}

const LOOK_MS = 2_500;

/** L'état des sous-tâches, relu tant qu'on le regarde. `null` : pas encore lu. */
export function useSeen(projectId: string, list: Chantier[]): Record<string, Seen> | null {
  const [seen, setSeen] = useState<Record<string, Seen> | null>(null);
  const key = JSON.stringify(list.flatMap((c) => c.subs.map((s) => [s.kind, s.id])));
  useEffect(() => {
    let dead = false;
    let timer = 0;
    const subs = (JSON.parse(key) as [Sub["kind"], string][]).map(([kind, id]) => ({ kind, id, title: "", created: "" }));
    const again = async () => {
      const next = await look(projectId, subs).catch((e) => (console.warn("[chantier] look", e), null));
      if (dead) return;
      if (next) setSeen((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
      timer = window.setTimeout(() => void again(), LOOK_MS);
    };
    void again();
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [projectId, key]);
  return seen;
}

const salt = () => Math.random().toString(36).slice(2, 6).padEnd(4, "0");

/** Rattache une sous-tâche. */
export const attach = (projectId: string, id: string, sub: Omit<Sub, "created">) =>
  change(projectId, id, (c) =>
    c.subs.some((s) => s.id === sub.id)
      ? null
      : { ...c, subs: [...c.subs, { ...sub, created: new Date().toISOString() }] }
  );

/** Ouvre une conversation rattachée au chantier, et lui envoie sa consigne. */
export async function openSub(projectId: string, c: Chantier, title: string, brief: string): Promise<Sub> {
  const id = `c${Date.now().toString(36)}${salt()}`;
  await invoke("conversation_create", {
    projectId,
    id,
    title,
    after: null,
    // Celles d'un même chantier se rangent dans un même cadre.
    pane: `chantier-${c.id}`,
    pending: false,
  });
  const { subs } = await attach(projectId, c.id, { kind: "conversation", id, title });
  await emit("conversations://changed", { projectId });
  // Comme pour un message venu d'ailleurs (`bridge.ts`) : la page qui montrera
  // ce fil n'est peut-être pas celle-ci, donc on le dit à toutes.
  await streamOf(id).start(projectId);
  await emit("agent://said", {
    conversation: id,
    from: "chantier",
    said: { text: brief, by: translate("chantier.chief") },
  });
  await invoke("agent_prompt", { projectId, conversation: id, text: briefFor(c, brief) });
  return subs.find((s) => s.id === id)!;
}

// ------------------------------------------------------------------- le chef

/** Les échanges gardés pour l'écran. Le chef, lui, n'en reçoit que deux. */
const KEEP = 100;

/** Le chantier dont cette session est le chef, en ce moment. */
export async function chantierOf(projectId: string, conversation: string): Promise<Chantier> {
  const c = (await readAll(projectId)).find((x) => running(x)?.id === conversation);
  if (!c) throw new Error("Cette conversation n'est pas celle d'un chef de chantier au travail.");
  return c;
}

/** Parler au chef : une session neuve, qui part de la fiche et de l'état présent. */
export async function tellChief(projectId: string, id: string, text: string): Promise<void> {
  const talk = chiefId(Date.now(), salt());
  const c = await change(projectId, id, (now) => {
    if (running(now)) throw new Error(translate("chantier.busy"));
    return { ...now, turns: [...now.turns, { id: talk, at: new Date().toISOString(), text }].slice(-KEEP) };
  });
  // Le message est écrit : ce qui suit peut prendre son temps.
  void (async () => {
    try {
      const seen = await look(projectId, c.subs);
      const stream = streamOf(talk);
      await stream.start(projectId);
      await stream.prompt(promptFor(c, seen, text), { echoText: text });
    } catch (e) {
      await ended(projectId, id, talk, errorText(e), true);
    }
  })().catch(console.error);
}

/** Son tour est fini : la réponse rejoint le chantier, la session s'arrête. */
export async function ended(projectId: string, id: string, talk: string, text: string, failed = false): Promise<void> {
  await change(projectId, id, (c) => {
    if (running(c)?.id !== talk) return null;
    const reply = text.trim() || translate("chantier.noReply");
    return {
      ...c,
      turns: c.turns.map((t) => (t.id === talk ? { ...t, reply, ...(failed || !text.trim() ? { failed: true } : {}) } : t)),
    };
  });
  await invoke("agent_stop", { projectId, conversation: talk }).catch(() => {});
}

/** Le temps qu'un agent démarre : avant, « personne ne travaille » ne prouve rien. */
const BOOT_MS = 90_000;

/** L'application a été fermée pendant que le chef répondait. */
async function resume(projectId: string, seen: Chantier): Promise<void> {
  const turn = running(seen);
  if (!turn || peek(turn.id).inFlight > 0) return;
  const working = async () => ((await invoke<Record<string, number>>("agent_turning"))[turn.id] ?? 0) > 0;
  for (;;) {
    // Il travaille encore : on se branche dessus, et sa fin s'entend (`ChantierEngine`).
    if (await working()) return streamOf(turn.id).start(projectId);
    const { text, error } = lastWords(await entriesOf(projectId, turn.id));
    if (text || error) return ended(projectId, seen.id, turn.id, text || error, !text);
    if (Date.now() - Date.parse(turn.at) > BOOT_MS) {
      return ended(projectId, seen.id, turn.id, translate("chantier.cutOff"), true);
    }
    await sleep(3_000);
    const now = await read(projectId, seen.id);
    if (!now || running(now)?.id !== turn.id || peek(turn.id).inFlight > 0) return;
  }
}
