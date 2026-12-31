import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { errorText } from "../agentIpc";
import { ipc } from "../ipc";
import { isChief } from "../lib/chantier";
import { answersOf, byAge, isTalk, lastWork, needsHuman, over, refOf, stepOf, type Run } from "../lib/process";
import {
  findAnswer,
  findProcess,
  gateMark,
  matchInputs,
  REDO,
  sayProcesses,
  sayTask,
  type To,
} from "../lib/processSay";
import { peek } from "./agentStream";
import { crewAct, isCrewAct, type CrewAct } from "./crew";
import { attachRun, chiefAct, type ChiefAct } from "./chantierTools";
import {
  answerGate,
  filesOf,
  latestFiles,
  loadedView,
  placeOf,
  processOf,
  readText,
  reloadProcesses,
  retryRun,
  startProcess,
} from "./process";

/**
 * **Les process, vus d'un outil.** Quatre gestes — lister, lancer, lire,
 * répondre — pour deux appelants : l'agent d'une conversation (`mcp.rs`) et
 * l'assistant vocal (`bridge.ts`). Les deux passent par `process::act`, côté
 * Rust, qui tend la demande ici ; une seule fenêtre la prend (`process_take`).
 *
 * Rien n'est décidé ici : ce sont les gestes de l'écran, dits autrement.
 */
export interface Act {
  action: "list" | "start" | "read" | "answer";
  to: To;
  /** L'agent qui appelle : sa conversation sera prévenue de la fin. */
  conversation?: string;
  process?: string;
  inputs?: Record<string, unknown>;
  task?: string;
  gate?: string;
  answer?: string;
  remarks?: string;
}

/** Les gestes d'un chef de chantier prennent le même chemin, sous leur préfixe. */
const isProcessAct = (a: Act | ChiefAct): a is Act => !a.action.startsWith("chantier-");

export interface Done {
  text: string;
  /** Les images des derniers rendus, relatives à la racine du projet. */
  images: string[];
}

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const TEXT = /\.(md|txt)$/i;

/** À une porte, ce qu'elle montre ; sinon les derniers rendus. */
async function filesFor(projectId: string, run: Run): Promise<{ step: string; files: string[] }> {
  const place = await placeOf(projectId);
  const p = processOf(run, place);
  if (run.phase === "gate") {
    const refs = answersOf(p, run).shows.map((s) => refOf(p, run, place, s));
    const files: string[] = [];
    for (const r of refs) {
      const all = (await filesOf(projectId, r.paths)).flat();
      const { now, old } = byAge(all, lastWork(run, r.label.split(".")[0]));
      files.push(...(now.length ? now : old).map((f) => f.path));
    }
    if (files.length) return { step: stepOf(p, run).name, files: [...new Set(files)] };
  }
  const last = await latestFiles(projectId, run);
  return { step: last.step, files: last.files.map((f) => f.path) };
}

async function read(projectId: string, run: Run, to: To): Promise<Done> {
  const p = processOf(run, await placeOf(projectId));
  const { step, files } = await filesFor(projectId, run);
  const texts: { path: string; text: string }[] = [];
  // L'agent ouvre les fichiers lui-même ; à la voix, c'est tout ce qu'on aura.
  if (to === "voice" && (needsHuman(run) || over(run))) {
    for (const path of files.filter((f) => TEXT.test(f)).slice(0, 3)) {
      const text = await readText(projectId, path).catch(() => null);
      if (text) texts.push({ path, text });
    }
  }
  let talk: Parameters<typeof sayTask>[0]["talk"];
  if (run.current) {
    const s = peek(run.current);
    const open = await invoke<{ id: string; title: string }[]>("conversations_list", { projectId });
    const tool = [...s.entries].reverse().find((e) => e.kind === "tool");
    talk = {
      title: open.find((c) => c.id === run.current)?.title ?? run.id,
      doing: tool?.kind === "tool" ? tool.title : "",
      asks: !!s.permission || !!s.elicitation || !!s.ask,
    };
  }
  const root = (await ipc.getProject(projectId))?.path.replace(/\\/g, "/").replace(/\/$/, "") ?? "";
  return {
    text: sayTask({
      p,
      run,
      files: to === "agent" ? files.map((f) => `${root}/${f}`) : files,
      filesOf: step,
      texts,
      talk,
      to,
    }),
    images: files.filter((f) => IMAGE.test(f)),
  };
}

export async function act(projectId: string, a: Act | ChiefAct): Promise<Done> {
  if (!isProcessAct(a)) {
    const text = await chiefAct(projectId, a, async (task) =>
      (await act(projectId, { action: "read", to: "agent", task })).text
    );
    return { text, images: [] };
  }
  const from = a.to === "agent" ? "agent" : "human";
  const find = async (): Promise<Run> => {
    const { runs } = await loadedView(projectId);
    const run = runs.find((r) => r.id === a.task);
    if (!run) throw new Error(`Pas de tâche « ${a.task ?? ""} » dans ce projet.`);
    return run;
  };

  if (a.action === "list") {
    await loadedView(projectId);
    await reloadProcesses(projectId);
    const v = await loadedView(projectId);
    if (v.error) throw new Error(v.error);
    return { text: sayProcesses(v.processes, v.runs, a.to), images: [] };
  }

  if (a.action === "start") {
    // Une étape qui relancerait son propre process n'aurait pas de fin.
    if (a.conversation && isTalk(a.conversation)) {
      throw new Error("Cette conversation est elle-même une étape d'un process : elle ne peut pas en lancer un.");
    }
    await loadedView(projectId);
    await reloadProcesses(projectId);
    const v = await loadedView(projectId);
    if (v.error) throw new Error(v.error);
    const p = findProcess(v.processes.flatMap((l) => (l.process ? [l.process] : [])), a.process ?? "");
    if (!p.from.includes(from)) {
      throw new Error(`« ${p.name} » ne se lance pas ${from === "agent" ? "par un agent : propose à l'humain de le faire" : "à la main"}.`);
    }
    const inputs = matchInputs(p, a.inputs ?? {});
    let asker: Run["asker"];
    // Un chef n'est pas prévenu à la fin : il relit l'état de tout à chaque message.
    const chief = !!a.conversation && isChief(a.conversation);
    if (a.conversation && !chief) {
      const open = await invoke<{ id: string; title: string }[]>("conversations_list", { projectId });
      asker = { conversation: a.conversation, title: open.find((c) => c.id === a.conversation)?.title ?? "" };
    }
    const run = await startProcess(projectId, p.id, inputs, { from, asker, voice: a.to === "voice" || undefined });
    if (a.conversation && chief) await attachRun(projectId, a.conversation, run);
    const first = `Première étape : « ${p.steps[0].name} ».`;
    return {
      text:
        a.to === "agent"
          ? `Lancée : « ${run.title} » [task: ${run.id}]. ${first} Elle avance seule ; ${chief ? "elle est rattachée au chantier, où son état se lit" : "cette conversation recevra un message à la fin"}. L'humain la suit dans l'onglet Process et répond lui-même à ses portes.`
          : `Lancée : « ${run.title} » [tache_id: ${run.id}]. ${first} lire_tache dit où elle en est.`,
      images: [],
    };
  }

  if (a.action === "read") return read(projectId, await find(), a.to);

  if (a.action !== "answer") throw new Error("geste inconnu");
  // Une porte existe pour qu'un humain regarde : l'agent n'a pas cet outil.
  if (a.to !== "voice") throw new Error("C'est à l'humain de répondre.");
  const run = await find();
  if (!needsHuman(run)) throw new Error("Cette tâche n'attend rien de l'humain en ce moment : relis lire_tache.");
  if (a.gate !== gateMark(run)) {
    throw new Error("Ce n'est plus la même question : rien n'est parti. Relis lire_tache et lis-la-lui.");
  }
  const want = a.answer ?? "";
  if (run.blocked) {
    if (want.trim().toLowerCase() !== REDO) throw new Error(`L'étape est bloquée : la seule réponse ici est « ${REDO} ».`);
    if (run.phase === "gate") throw new Error("Cette étape ne se refait pas d'ici : il faut la regarder au PC.");
    await retryRun(projectId, run.id);
    return { text: `L'étape recommence, dans une conversation neuve. lire_tache dit où elle en est.`, images: [] };
  }
  const p = processOf(run, await placeOf(projectId));
  const picked = findAnswer(p, run, want);
  const said = (a.remarks ?? "").trim();
  if (picked.asks && !picked.optional && !said) {
    throw new Error(`« ${picked.name} » demande des remarques (${picked.asks}) : rien n'est parti. Demande-les-lui.`);
  }
  if (!(await answerGate(projectId, run.id, picked.name, said))) {
    throw new Error("Quelqu'un a répondu entre-temps : rien n'est parti. Relis lire_tache.");
  }
  const { text } = await read(projectId, await find(), a.to);
  return { text: `Réponse « ${picked.name} » donnée${said ? ", avec ses remarques" : ""}.\n${text}`, images: [] };
}

/**
 * À l'écoute dans la fenêtre du service, pour tous les projets
 * (`windows/ServiceRoot`), et dans celle de chaque projet — la seule quand
 * l'application tourne sans service. Le premier qui prend exécute.
 */
export function hearActs(wants: (projectId: string) => boolean): () => void {
  const un = listen<{ actId: number; projectId: string; body: Act | ChiefAct | CrewAct }>("process://act", async (e) => {
    const { actId, projectId, body } = e.payload;
    // Un agent autonome ne dépend d'aucune fenêtre qu'on peut fermer.
    if (isCrewAct(body) ? getCurrentWindow().label !== "service" : !wants(projectId)) return;
    if (!(await invoke<boolean>("process_take", { id: actId }))) return;
    const doing = isCrewAct(body)
      ? crewAct(projectId, body).then((): Done => ({ text: "", images: [] }))
      : act(projectId, body);
    const reply = await doing.then(
      (d) => ({ ok: true, ...d }),
      (err) => ({ ok: false, text: errorText(err) })
    );
    await invoke("mcp_reply", { id: actId, text: JSON.stringify(reply) });
  });
  return () => void un.then((f) => f());
}
