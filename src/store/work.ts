import { hidden } from "./hidden";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { links, projectRows, remote } from "./remote";

/**
 * Les enchaînements et les notes, entre le poste et le téléphone.
 *
 * **Une file d'enchaînement ne vit que dans la fenêtre de son projet** : c'est
 * elle qui tient les créneaux et lance les tâches (`Workspace.tsx`). Elle
 * diffuse son état (`chain://view`) ; on le publie ici. Le téléphone demande
 * un geste ; on le lui relaie (`chain://act`). Fenêtre fermée, rien ne tourne
 * — et on le dit, plutôt que d'accepter un geste qui ne partirait jamais.
 *
 * Seule la fenêtre qui porte le pont appelle ce module.
 */

interface ChainTask {
  id: string;
  chain: string;
  title: string;
  state: string;
  created: string;
  started: string;
  updated: string;
  result: string;
}

interface View {
  projectId: string;
  queue: boolean;
  framing: string[];
  tasks: ChainTask[];
}

/** Le dernier état vu de chaque projet, et quand : la fenêtre le redit toutes
 *  les trente secondes, son silence veut dire qu'elle est fermée. */
const views = new Map<string, { view: View; at: number }>();
const SILENT = 75_000;

const rowOf = (project: string) =>
  [...projectRows.entries()].find(([, local]) => local === project)?.[0];

const live = (project: string) => {
  const v = views.get(project);
  return !!v && Date.now() - v.at < SILENT;
};

/** Ce qui a été publié, pour ne réécrire que ce qui change. */
const sent = new Map<string, string>();

async function write(key: string, value: string, go: () => PromiseLike<{ error: unknown }>) {
  if (sent.get(key) === value) return;
  const r = await go();
  if (r.error) console.warn("[work]", key, r.error);
  else sent.set(key, value);
}

/** La file d'un projet, publiée sur chacun de ses onglets d'enchaînement. */
async function publish(project: string) {
  const c = remote.client();
  const row = rowOf(project);
  if (!c || !row) return;
  const on = live(project);
  await write(`live:${row}`, String(on), () =>
    c.from("projects").update({ live: on }).eq("id", row)
  );

  // Fenêtre fermée : on garde la dernière file publiée plutôt que de la vider.
  // Elle ne bouge plus, mais elle dit encore ce qui était en route.
  const v = views.get(project)?.view;
  if (!v) return;
  for (const [conversation, l] of links) {
    if (l.project !== project || l.kind !== "chain") continue;
    const chain = {
      queue: v.queue,
      tasks: v.tasks
        .filter((k) => k.chain === conversation)
        .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id))
        .map((k) => ({ ...k, framing: v.framing.includes(k.id) })),
    };
    const json = JSON.stringify(chain);
    await write(`chain:${l.row}`, json, () =>
      c.from("conversations").update({ chain, updated_at: new Date().toISOString() }).eq("id", l.row)
    );
  }
}

interface ChainRequest {
  action: "send" | "approve" | "cancel" | "retry" | "closeAll" | "resume";
  /** L'onglet d'enchaînement, sa ligne dans la base. */
  conversation?: string;
  id?: string;
  text?: string;
  confirm?: boolean;
}

export interface Req {
  id: string;
  project_id?: string;
  kind: string;
  payload: Record<string, unknown>;
}

/**
 * Un geste sur une file, venu du téléphone. Refusé si la fenêtre du projet est
 * fermée : il ne partirait pas, et le téléphone doit le savoir.
 */
export async function onChain(r: Req): Promise<string | null> {
  const project = r.project_id ? projectRows.get(r.project_id) : undefined;
  if (!project) return "skip";
  // Aucune fenêtre ne montre le projet : l'atelier caché du service prend la
  // file (`store/hidden.ts`). Il se signale comme une fenêtre le ferait.
  if (!live(project)) {
    await hidden.mount(project);
    for (let i = 0; i < 40 && !live(project); i++) await new Promise((r) => setTimeout(r, 500));
  }
  if (!live(project)) return "La fenêtre du projet est fermée sur le PC : la file n'avance pas.";
  hidden.touch(project);
  const p = r.payload as unknown as ChainRequest;
  const chain = p.conversation
    ? [...links.entries()].find(([, l]) => l.row === p.conversation)?.[0]
    : undefined;
  // Sans onglet, `send` et `closeAll` ne visent rien : on le dit plutôt que de
  // rendre la demande comme faite.
  if (!chain && (p.action === "send" || p.action === "closeAll")) {
    return "Cet enchaînement n'est plus ouvert sur le PC.";
  }
  await emit("chain://act", {
    projectId: project,
    action: p.action,
    chain,
    id: p.id,
    text: p.text,
    confirm: p.confirm,
  });
  return null;
}

/**
 * Une note ajoutée depuis le téléphone, **à la fin** de `notes.md`.
 *
 * Le carnet ouvert sur le PC en est prévenu (`notes://changed`) et relit le
 * fichier — ou, s'il est en pleine saisie, rajoute la note après son propre
 * enregistrement, pour qu'elle ne soit pas écrasée.
 */
export async function onNote(r: Req): Promise<string | null> {
  const project = r.project_id ? projectRows.get(r.project_id) : undefined;
  if (!project) return "skip";
  const text = String(r.payload.text ?? "").trim();
  if (!text) return null;
  const now = await invoke<string>("read_notes", { id: project });
  const added = `${text}\n\n_— depuis le téléphone_`;
  const next = `${now.trimEnd()}${now.trim() ? "\n\n" : ""}${added}\n`;
  await invoke("write_notes", { id: project, content: next });
  await emit("notes://changed", { projectId: project, added });
  // Le téléphone relit les notes publiées : on les republie tout de suite.
  void remote.sync();
  return null;
}

let started = false;
export function startWork() {
  if (started) return;
  started = true;
  void listen<View>("chain://view", (e) => {
    views.set(e.payload.projectId, { view: e.payload, at: Date.now() });
    void publish(e.payload.projectId);
  });
  void listen<{ projectId: string }>("chain://gone", (e) => {
    views.delete(e.payload.projectId);
    void publish(e.payload.projectId);
  });
  // Une fenêtre qui meurt sans prévenir : son silence finit par se voir.
  setInterval(() => {
    for (const project of projectRows.values()) void publish(project);
  }, 30_000);
}
