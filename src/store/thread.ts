import { invoke } from "@tauri-apps/api/core";
import { links, projectRows, remote } from "./remote";
import { castActivity } from "./activityCast";
import { fixImageLinks, imagePaths } from "../lib/agentImages";
import { LateLink } from "../lib/lateLink";
import type { ToolEvent } from "../agentIpc";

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
  /** Écrit par un membre invité : son nom. */
  by?: string;
  steering?: boolean;
}

/** Les derniers échanges seulement : un aperçu du fil, pas son archive. */
const KEEP = 40;
/** Garder la fin côté agent, où arrive la conclusion après les relances. */
const ITEM_MAX = 8000;
const REPLY_MAX = 4000;

function tail(text: string, limit: number) {
  // Ne pas envoyer à Postgres la moitié d'un emoji.
  return text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "");
}

const threads = new Map<string, Item[]>();

/** Ce qu'un fil a dit et vécu avant d'avoir sa ligne : rattrapé au lien
 *  (`seed`), l'état par le pont (`bridge.ts`). */
export const late = new LateLink<Item>();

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
  const loaded = threads.get(conversation);
  if (loaded) return loaded;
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

/**
 * Une image nommée par l'agent, telle que le téléphone la reçoit : le chemin
 * écrit (`p`), et sa copie dans le seau (`s`). Sans `s`, le fichier est
 * introuvable sur le poste — le téléphone le dit au lieu d'afficher un lien mort.
 */
interface Img {
  p: string;
  s?: string;
  /** Hors du projet et des fichiers de la session : jamais envoyée — voir `inside`, côté Rust. */
  far?: true;
}

/**
 * Les images d'une conversation, envoyées au téléphone.
 *
 * Le téléphone ne voit pas le disque du PC : un chemin n'y mène nulle part. On
 * envoie donc une copie — réduite à 1280 pixels, en JPEG, par
 * `image_for_phone` — dans le seau privé `attachments`, sous
 * `<compte>/out/<conversation>/<clé>.jpg`. Les règles du seau (voir
 * `supabase/attachments.sql`) ne laissent lire ce dossier qu'au compte qui
 * l'a écrit ; le téléphone y accède par une adresse signée, de courte durée.
 *
 * La clé suit le fichier (chemin, taille, date) : republier le fil ne renvoie
 * rien de ce qui est déjà parti. Et ce que le fil ne nomme plus est effacé —
 * le seau ne garde que les images des quarante derniers messages.
 */
const uploaded = new Map<string, Set<string>>();

async function folderOf(): Promise<string | null> {
  const c = remote.client();
  if (!c) return null;
  const { data } = await c.auth.getSession();
  return data.session ? `${data.session.user.id}/out` : null;
}

function bytesOf(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function images(
  project: string,
  row: string,
  conversation: string,
  items: Item[]
): Promise<Map<Item, Img[]>> {
  const out = new Map<Item, Img[]>();
  if (!(await folderOf())) return out;
  const lists = items
    .filter((i) => i.k === "agent")
    .map((item) => ({ item, paths: imagePaths(item.t) }))
    .filter((l) => l.paths.length > 0);
  const sent = await sendImages(project, row, lists.map((l) => l.paths), conversation);
  sent?.forEach((list, i) => out.set(lists[i].item, list));
  return out;
}

/**
 * Envoie des images du projet dans le dossier `row` du seau, une liste par
 * liste demandée, et efface celles d'avant que plus rien ne nomme.
 * `null` : pas de compte relié.
 */
export async function sendImages(
  project: string,
  row: string,
  lists: string[][],
  conversation?: string
): Promise<Img[][] | null> {
  const c = remote.client();
  const root = await folderOf();
  if (!c || !root) return null;
  const dir = `${root}/${row}`;
  const bucket = c.storage.from("attachments");

  let have = uploaded.get(row);
  if (!have) {
    const l = await bucket.list(dir, { limit: 1000 });
    have = new Set((l.data ?? []).map((f) => f.name));
    uploaded.set(row, have);
  }

  const out: Img[][] = [];
  const used = new Set<string>();
  for (const paths of lists) {
    const list: Img[] = [];
    for (const p of paths) {
      try {
        const meta = await invoke<{ key: string } | null>("image_for_phone", {
          projectId: project,
          path: p,
          bytes: false,
          conversation,
        });
        if (!meta) {
          list.push({ p });
          continue;
        }
        const name = `${meta.key}.jpg`;
        if (!have.has(name)) {
          const img = await invoke<{ data: string } | null>("image_for_phone", {
            projectId: project,
            path: p,
            bytes: true,
            conversation,
          });
          if (!img) {
            list.push({ p });
            continue;
          }
          const up = await bucket.upload(`${dir}/${name}`, bytesOf(img.data), {
            contentType: "image/jpeg",
          });
          // Déjà là (un autre poste, une vie précédente) : c'est ce qu'on voulait.
          if (up.error && !/exist|duplicate/i.test(up.error.message)) throw up.error;
          have.add(name);
        }
        used.add(name);
        list.push({ p, s: `${dir}/${name}` });
      } catch (e) {
        if (String(e).includes("outside project")) {
          list.push({ p, far: true });
          continue;
        }
        // Illisible, ou le seau a refusé : le message part sans cette image,
        // et dit qu'elle manque plutôt que de bloquer tout le fil.
        console.warn("[thread] image", p, e);
        list.push({ p });
      }
    }
    out.push(list);
  }

  const stale = [...have].filter((n) => !used.has(n));
  if (stale.length) {
    const r = await bucket.remove(stale.map((n) => `${dir}/${n}`));
    if (!r.error) for (const n of stale) have.delete(n);
  }
  return out;
}

/** Une publication à la fois par fil : deux envois d'image croisés écriraient
 *  le fil dans le désordre, et le plus ancien gagnerait. */
const publishing = new Map<string, Promise<void>>();

function publish(conversation: string, reply?: string): Promise<void> {
  const shown = threads.get(conversation)?.slice(-KEEP);
  if (!shown) return Promise.resolve();
  const next = (publishing.get(conversation) ?? Promise.resolve())
    .then(() => write(conversation, shown, reply))
    .catch((e) => console.warn("[thread] publish", e));
  publishing.set(conversation, next);
  return next;
}

async function write(conversation: string, shown: Item[], reply?: string) {
  const c = remote.client();
  const l = links.get(conversation);
  if (!c || !l) return;
  const imgs = await images(l.project, l.row, conversation, shown).catch((e) => {
    console.warn("[thread] images", e);
    return new Map<Item, Img[]>();
  });
  const r = await c
    .from("conversations")
    .update({
      // Les deux lectures du connecteur voient la même réponse au même instant.
      ...(reply ? { last_reply: tail(reply, REPLY_MAX) } : {}),
      transcript: shown.map((i) => {
        const img = imgs.get(i);
        return { ...i, t: i.k === "agent" ? tail(fixImageLinks(i.t), ITEM_MAX) : i.t.slice(0, ITEM_MAX), ...(img?.length ? { img } : {}) };
      }),
      updated_at: new Date().toISOString(),
    })
    .eq("id", l.row);
  if (r.error) console.warn("[thread] publish", r.error.message);
}

/** Quelqu'un vient de parler dans le fil — ici, dans une autre vue, ou au téléphone. */
export async function said(
  conversation: string,
  s: { text: string; phone?: boolean; voice?: boolean; steering?: boolean; by?: string }
) {
  const item: Item = {
    k: "user",
    t: s.text,
    ...(s.phone ? { phone: true } : {}),
    ...(s.voice ? { voice: true } : {}),
    ...(s.by ? { by: s.by } : {}),
    ...(s.steering ? { steering: true } : {}),
  };
  const l = links.get(conversation);
  // Pas encore relié — un fil neuf l'est souvent en plein premier tour : le
  // message est gardé pour le lien, sans quoi le téléphone ne le verrait
  // qu'en fin de tour, quand le disque le rattrape.
  if (!l) return late.hold(conversation, item);
  const items = await load(conversation, l.project);
  items.push(item);
  await publish(conversation);
}

/** La fin d'un tour : ce que l'agent a dit rejoint le fil. */
export async function replied(conversation: string, text: string) {
  const l = links.get(conversation);
  // Fini sans lien : le disque porte maintenant le tour, rien à garder.
  if (!l) return late.ended(conversation);
  if (!text.trim()) return;
  const items = await load(conversation, l.project);
  const last = items[items.length - 1];
  if (last?.k === "agent") items[items.length - 1] = { ...last, t: `${last.t}\n\n${text}` };
  else items.push({ k: "agent", t: text });
  await publish(conversation, text);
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
  const disk = await load(conversation, l.project);
  // Relié en cours de tour : le disque n'a pas encore ce tour (il est écrit à
  // sa fin), on y ajoute ce qui a été dit avant le lien.
  const items = late.merge(conversation, disk);
  threads.set(conversation, items);
  const last = items[items.length - 1];
  await publish(conversation, last?.k === "agent" ? last.t : undefined);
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

export function step(conversation: string, t: ToolEvent) {
  if (!links.has(conversation)) return;
  const steps = activity.get(conversation) ?? [];
  const over = t.status === "completed" || t.status === "failed";
  const s = steps.find((x) => x.id === t.id);
  if (!s) {
    steps.push({ id: t.id, title: t.title ?? "outil", done: over });
  } else {
    if (t.title) s.title = t.title;
    if (over) s.done = true;
  }
  activity.set(conversation, steps.slice(-STEPS));
  dirty.add(conversation);
}

/**
 * Le direct passe par un Broadcast (`activityCast.ts`), sans rien écrire. La
 * base n'en garde qu'une copie lente, au plus une par minute et par fil : le
 * connecteur vocal, qui ne tient pas de canal ouvert, la lit pour dire ce que
 * fait l'agent. Avant, c'était une écriture toutes les trois secondes, et
 * chacune envoyait la ligne entière — fil compris — à chaque téléphone.
 */
const STORE_EVERY_MS = 60_000;
/** Quand la copie de la base a été écrite pour la dernière fois, par fil. */
const stored = new Map<string, number>();

/** Le projet d'une conversation, tel que la base le nomme. */
function projectRowOf(localProject: string): string | null {
  for (const [row, local] of projectRows) if (local === localProject) return row;
  return null;
}

export async function flush() {
  const c = remote.client();
  if (!c) return;
  for (const conversation of [...dirty]) {
    dirty.delete(conversation);
    const l = links.get(conversation);
    if (!l) continue;
    const steps = (activity.get(conversation) ?? []).map(({ title, done }) => ({ title, done }));
    const project = projectRowOf(l.project);
    if (project) void castActivity(c, project, l.row, steps);
    const last = stored.get(conversation) ?? 0;
    if (Date.now() - last < STORE_EVERY_MS) continue;
    stored.set(conversation, Date.now());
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
  const project = projectRowOf(l.project);
  if (project) void castActivity(c, project, l.row, null);
  // La copie lente n'est effacée que si elle a été écrite.
  if (!stored.has(conversation)) return;
  stored.delete(conversation);
  await c.from("conversations").update({ activity: null }).eq("id", l.row);
}
