import { invoke } from "@tauri-apps/api/core";
import { links, remote } from "./remote";

/**
 * Le fil d'une conversation, et ce qui s'y passe, portés au téléphone.
 *
 * Le pont (`bridge.ts`) dit l'état d'un fil ; ici, son contenu : les messages
 * échangés, et pendant un tour, les derniers outils de l'agent. Seule la
 * fenêtre qui porte le pont appelle ce module.
 */

/**
 * Un message du fil, tel que le téléphone le montre : qui parle, et quoi. Les
 * outils, les pensées, les différences de fichiers restent sur le PC — sur un
 * petit écran, ils noient ce qui a été dit.
 */
interface Item {
  k: "user" | "agent";
  t: string;
  phone?: boolean;
  /** Déposé par l'assistant vocal. */
  voice?: boolean;
  steering?: boolean;
}

/** Les derniers échanges seulement : un aperçu du fil, pas son archive. */
const KEEP = 40;
/** Un message très long est coupé : c'est le début qu'on relit sur un téléphone. */
const ITEM_MAX = 8000;

const threads = new Map<string, Item[]>();

interface DiskEntry {
  kind: string;
  text?: string;
  steering?: boolean;
}

/**
 * Le fil d'une conversation, relu du disque la première fois. Les réponses de
 * l'agent entre deux messages de l'humain ne font qu'une : sur le PC, un outil
 * les coupe en morceaux, ici il n'y a plus d'outil pour les séparer.
 */
async function load(conversation: string, project: string): Promise<Item[]> {
  const known = threads.get(conversation);
  if (known) return known;
  const disk = await invoke<DiskEntry[]>("transcript_read", {
    projectId: project,
    conversation,
  }).catch(() => [] as DiskEntry[]);
  const items: Item[] = [];
  for (const e of disk) {
    if (e.kind === "user" && e.text) {
      items.push({ k: "user", t: e.text, ...(e.steering ? { steering: true } : {}) });
    } else if (e.kind === "agent" && e.text) {
      const last = items[items.length - 1];
      if (last?.k === "agent") last.t += `\n\n${e.text}`;
      else items.push({ k: "agent", t: e.text });
    }
  }
  threads.set(conversation, items);
  return items;
}

async function publish(conversation: string) {
  const c = remote.client();
  const l = links.get(conversation);
  const items = threads.get(conversation);
  if (!c || !l || !items) return;
  const r = await c
    .from("conversations")
    .update({
      transcript: items.slice(-KEEP).map((i) => ({ ...i, t: i.t.slice(0, ITEM_MAX) })),
      updated_at: new Date().toISOString(),
    })
    .eq("id", l.row);
  if (r.error) console.warn("[thread] publish", r.error.message);
}

/** Quelqu'un vient de parler dans le fil — ici, dans une autre vue, ou au téléphone. */
export async function said(
  conversation: string,
  s: { text: string; phone?: boolean; voice?: boolean; steering?: boolean }
) {
  const l = links.get(conversation);
  if (!l) return;
  const items = await load(conversation, l.project);
  items.push({
    k: "user",
    t: s.text,
    ...(s.phone ? { phone: true } : {}),
    ...(s.voice ? { voice: true } : {}),
    ...(s.steering ? { steering: true } : {}),
  });
  await publish(conversation);
}

/** La fin d'un tour : ce que l'agent a dit rejoint le fil. */
export async function replied(conversation: string, text: string) {
  const l = links.get(conversation);
  if (!l || !text.trim()) return;
  const items = await load(conversation, l.project);
  const last = items[items.length - 1];
  if (last?.k === "agent") last.t += `\n\n${text}`;
  else items.push({ k: "agent", t: text });
  await publish(conversation);
}

/** Les fils déjà publiés depuis le disque : une fois suffit, ensuite chaque
 *  tour les tient à jour. */
const seeded = new Set<string>();

/** Le fil entier, publié tel qu'il est sur le disque — à l'ouverture du pont,
 *  et pour une conversation qui apparaît ensuite (projet coché, compte
 *  changé), pour que le téléphone ne commence pas sur une page blanche. */
export async function seed(conversation: string) {
  const l = links.get(conversation);
  if (!l || seeded.has(conversation)) return;
  seeded.add(conversation);
  threads.delete(conversation);
  await load(conversation, l.project);
  await publish(conversation);
}

/**
 * Ce que l'agent fait pendant le tour : ses derniers outils. Écrit au plus
 * toutes les trois secondes — un tour en appelle des dizaines, et chaque
 * écriture réveille le téléphone.
 */
interface Step {
  id: string;
  title: string;
  done: boolean;
}
const activity = new Map<string, Step[]>();
const dirty = new Set<string>();
const STEPS = 6;

export function step(conversation: string, u: Record<string, unknown>) {
  if (!links.has(conversation)) return;
  const steps = activity.get(conversation) ?? [];
  if (u.sessionUpdate === "tool_call") {
    steps.push({
      id: String(u.toolCallId ?? ""),
      title: String(u.title ?? u.kind ?? "outil"),
      done: false,
    });
  } else if (u.sessionUpdate === "tool_call_update") {
    const s = steps.find((x) => x.id === String(u.toolCallId));
    if (!s) return;
    if (typeof u.title === "string" && u.title) s.title = u.title;
    if (u.status === "completed" || u.status === "failed") s.done = true;
  } else return;
  activity.set(conversation, steps.slice(-STEPS));
  dirty.add(conversation);
}

export async function flush() {
  const c = remote.client();
  if (!c) return;
  for (const conversation of [...dirty]) {
    dirty.delete(conversation);
    const l = links.get(conversation);
    if (!l) continue;
    const steps = (activity.get(conversation) ?? []).map(({ title, done }) => ({ title, done }));
    const r = await c.from("conversations").update({ activity: steps }).eq("id", l.row);
    if (r.error) console.warn("[thread] activity", r.error.message);
  }
}

/** Le tour est fini : plus rien en cours. */
export async function idle(conversation: string) {
  activity.delete(conversation);
  dirty.delete(conversation);
  const c = remote.client();
  const l = links.get(conversation);
  if (!c || !l) return;
  await c.from("conversations").update({ activity: null }).eq("id", l.row);
}
