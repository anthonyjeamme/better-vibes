import { useEffect, useRef, useState } from "react";
import {
  supabase,
  type Ask,
  type Conversation,
  type Item,
  type Machine,
  type Org,
  type Profile,
  type RemoteProject,
  type Request,
  type Right,
  type Step,
} from "./supabase";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { ALL, partsFor, patched, reloader, type Part } from "./live";
import { deviceKey, direct, projectOf, setRoutes } from "./direct";

export interface Data {
  /** Mon compte. */
  me: string;
  machines: Machine[];
  projects: RemoteProject[];
  conversations: Conversation[];
  asks: Ask[];
  requests: Request[];
  /** Mes droits, projet par projet. `null` : la base ne les connaît pas encore
   *  (`supabase/access.sql` pas passé) — tout ce qu'on voit est alors à soi. */
  rights: Right[] | null;
  /** Mes organisations, et ceux qui en sont : pour dire à qui est une machine. */
  orgs: Org[];
  people: Profile[];
}

/** Ce qu'on lit d'une conversation pour les listes. Le fil, le document et
 *  la file d'enchaînement pèsent : ils se lisent à part, à l'ouverture. */
const CONVERSATION = "id,project_id,local_id,title,state,last_reply,activity,updated_at";
const CONVERSATION_EXTRAS = ["kind", "config", "archived_at"];
const CONVERSATION_KEYS = [...CONVERSATION.split(","), ...CONVERSATION_EXTRAS];

/** Ce qu'on tient d'un poste et d'un projet : une mise à jour ne pose que ça
 *  (les notes et les commandes d'un projet pèsent, et ne se lisent qu'à part). */
const MACHINE_KEYS = ["id", "name", "last_seen", "user_id", "org_id", "tunnel_host"];
const PROJECT_KEYS = ["id", "machine_id", "local_id", "name", "live"];

const TABLES = ["machines", "projects", "conversations", "asks", "requests", "project_access", "project_shares", "org_members"] as const;

/**
 * Tout ce que le compte voit, tenu à jour.
 *
 * Tout d'un bloc plutôt qu'écran par écran : c'est petit — quelques postes,
 * quelques projets, leurs fils — et un seul abonnement suffit alors pour que
 * chaque écran dise vrai.
 */
export function useData(): {
  data: Data | null;
  error: string | null;
  now: number;
  /** Relire tout de suite : après avoir changé un droit, rien ne le signale. */
  reload: () => Promise<void>;
} {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const again = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let alive = true;
    const me = hello();
    // Tant qu'une lecture complète n'a pas réussi, on ne relit pas par
    // morceaux : il n'y aurait rien sur quoi les poser.
    let whole = true;
    // Ce qui est affiché, tenu ici aussi : le direct y pose une ligne sans
    // attendre que React ait rendu.
    let current: Data | null = null;
    const put = (next: Data) => {
      current = next;
      setData(next);
    };

    const load = async (asked: ReadonlySet<Part>) => {
      const id = await me;
      const all = whole;
      const want = (part: Part) => all || asked.has(part);
      const skip = Promise.resolve(null);
      const [m, p, c, a, r, rights, orgs, people] = await Promise.all([
        want("machines") ? select("machines", "id,name,last_seen,user_id", ["org_id", "tunnel_host"], "name") : skip,
        want("projects") ? select("projects", "id,machine_id,local_id,name", ["live"], "name") : skip,
        want("conversations")
          ? select("conversations", CONVERSATION, CONVERSATION_EXTRAS, "updated_at", false)
          : skip,
        want("asks")
          ? supabase.from("asks").select("id,conversation_id,question,options,answer").order("created_at")
          : skip,
        want("requests")
          ? supabase
              .from("requests")
              .select("id,kind,project_id,conversation_id,payload,status,result")
              .order("created_at")
          : skip,
        want("rest") ? supabase.rpc("my_rights") : skip,
        want("rest") ? supabase.from("orgs").select("id,name").order("name") : skip,
        want("rest") ? supabase.from("profiles").select("id,email,name") : skip,
      ]);
      if (!alive) return;
      const failed = m?.error ?? p?.error ?? c?.error ?? a?.error ?? r?.error;
      if (failed) {
        // Ce qui a été lu à côté n'est pas posé : la prochaine relit tout.
        whole = true;
        setError(failed.message);
        return;
      }
      const got: Partial<Data> = { me: id };
      // Sans `access.sql` ni `orgs.sql`, ces trois lectures échouent : on
      // s'en passe, et l'appli marche comme avant.
      if (rights) got.rights = rights.error ? null : ((rights.data ?? []) as Right[]);
      if (orgs) got.orgs = (orgs.data ?? []) as Org[];
      if (people) got.people = (people.data ?? []) as Profile[];
      if (m) got.machines = (m.data ?? []) as unknown as Machine[];
      if (p) got.projects = ((p.data ?? []) as unknown as RemoteProject[]).map((x) => ({ ...x, live: !!x.live }));
      if (c) got.conversations = ((c.data ?? []) as unknown as Conversation[]).map((x) => ({ ...x, kind: x.kind ?? "" }));
      if (a) got.asks = (a.data ?? []) as Ask[];
      if (r) got.requests = (r.data ?? []) as Request[];
      if (all) whole = false;
      setError(null);
      if (all) put(got as Data);
      else if (current) put({ ...current, ...got });
      if (current) setRoutes(current.projects, current.machines, current.conversations);
      // La clé de ce téléphone, déposée dès qu'on est connecté : le poste la
      // relit chaque minute, elle sera connue avant le premier envoi.
      if (all) void deviceKey();
      setNow(Date.now());
    };
    // Au plus une relecture toutes les deux secondes, et jamais deux à la
    // fois : ce qui change entre-temps part dans la suivante.
    const reloads = reloader(load);
    again.current = () => reloads.request(ALL, true);
    void reloads.request(ALL, true);

    // Le direct : un changement relit sa table, pas tout (`partsFor`).
    let channel = supabase.channel("data");
    for (const table of TABLES) {
      channel = channel.on("postgres_changes", { event: "*", schema: "public", table }, (e) => {
        // Une ligne mise à jour — l'état d'un fil, la présence d'un poste, un
        // projet ouvert ou fermé : elle est déjà dans le message, inutile de
        // relire la table. Sauf si une relecture est en route : elle
        // écraserait ce qu'on pose, alors on la laisse faire.
        if (e.eventType === "UPDATE" && current && !reloads.busy()) {
          if (table === "conversations") {
            const next = patched(current.conversations, e.new, CONVERSATION_KEYS, e.errors);
            if (next) {
              put({
                ...current,
                conversations: next
                  .map((x) => (x.kind == null ? { ...x, kind: "" } : x))
                  .sort((x, y) => (y.updated_at ?? "").localeCompare(x.updated_at ?? "")),
              });
              return;
            }
          }
          // Le battement de chaque poste, chaque minute : une ligne à poser,
          // pas une relecture.
          if (table === "machines") {
            const next = patched(current.machines, e.new, MACHINE_KEYS, e.errors);
            if (next) {
              put({ ...current, machines: next });
              setRoutes(current.projects, current.machines, current.conversations);
              return;
            }
          }
          if (table === "projects") {
            const next = patched(current.projects, e.new, PROJECT_KEYS, e.errors);
            if (next) {
              put({ ...current, projects: next.map((x) => ({ ...x, live: !!x.live })) });
              return;
            }
          }
        }
        void reloads.request(partsFor(table, e.eventType));
      });
    }
    channel.subscribe();

    // L'activité d'un tour : un Broadcast privé par projet, que le poste
    // envoie sans rien écrire (`supabase/activity.sql`). Un canal par projet
    // visible, ouvert ou fermé quand la liste des projets change.
    const casts = new Map<string, RealtimeChannel>();
    const castFor = (projects: readonly RemoteProject[]) => {
      const want = new Set(projects.map((p) => p.id));
      for (const [id, ch] of casts) {
        if (want.has(id)) continue;
        void supabase.removeChannel(ch);
        casts.delete(id);
      }
      for (const id of want) {
        if (casts.has(id)) continue;
        const ch = supabase
          .channel(`activity:${id}`, { config: { private: true } })
          .on("broadcast", { event: "steps" }, ({ payload }) => {
            const { conversation, steps } = (payload ?? {}) as { conversation?: string; steps?: Step[] | null };
            if (!current || typeof conversation !== "string") return;
            const at = current.conversations.findIndex((x) => x.id === conversation);
            if (at < 0) return;
            const conversations = current.conversations.slice();
            conversations[at] = { ...conversations[at], activity: Array.isArray(steps) ? steps : null };
            put({ ...current, conversations });
          });
        ch.subscribe();
        casts.set(id, ch);
      }
    };
    const watched = setInterval(() => {
      if (current) castFor(current.projects);
    }, 5_000);

    // « En ligne » dépend de l'heure qu'il est, pas seulement des données.
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    // Revenir sur l'appli après l'avoir quittée : le direct a pu se couper.
    const back = () => {
      if (document.visibilityState === "visible") void reloads.request(ALL);
    };
    document.addEventListener("visibilitychange", back);

    return () => {
      alive = false;
      reloads.stop();
      void supabase.removeChannel(channel);
      clearInterval(watched);
      for (const ch of casts.values()) void supabase.removeChannel(ch);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  return { data, error, now, reload: () => again.current() };
}

/**
 * Se présenter à la base, une fois par ouverture : réclamer les invitations
 * faites à mon adresse, et laisser de quoi me nommer. Sur le PC, c'est le
 * poste qui le fait — mais un invité peut n'avoir que son téléphone. Le nom,
 * lui, reste celui que le poste a écrit : on ne crée que la ligne qui manque.
 */
async function hello(): Promise<string> {
  const user = (await supabase.auth.getSession()).data.session?.user;
  if (!user) return "";
  await supabase.rpc("claim_invites");
  if (user.email) {
    await supabase
      .from("profiles")
      .upsert({ id: user.id, email: user.email }, { onConflict: "id", ignoreDuplicates: true });
  }
  return user.id;
}

/** En ligne si le poste s'est signalé il y a moins de deux minutes : il le
 *  fait chaque minute. */
export const ONLINE = 2 * 60_000;

export function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "à l'instant";
  const m = Math.round(s / 60);
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

/**
 * Mon niveau sur un projet : 1 lire · 2 écrire · 3 décider · 4 ma machine.
 * La base refuse de toute façon ce que le niveau ne permet pas ; on s'en sert
 * pour ne pas montrer un bouton qui serait refusé.
 */
export function levelOf(data: Data, projectId: string): number {
  if (!data.rights) return 4;
  // Un projet qu'on voit, on peut au moins le lire.
  return data.rights.find((r) => r.project_id === projectId)?.level ?? 1;
}

export const canWrite = (data: Data, projectId: string) => levelOf(data, projectId) >= 2;
export const canDecide = (data: Data, projectId: string) => levelOf(data, projectId) >= 3;

/** Les projets que j'ouvre aux organisations : ceux de mes machines. */
export const managed = (data: Data) =>
  data.projects.filter((p) => data.rights?.some((r) => r.project_id === p.id && r.manage));

const TAGS: Record<number, string> = { 1: "lecture", 2: "écriture", 3: "décision" };

/** L'étiquette d'un projet qui n'est pas à moi : ce que j'y peux. */
export function tagOf(data: Data, projectId: string): string | null {
  return TAGS[levelOf(data, projectId)] ?? null;
}

/** À qui est une machine qui n'est pas la mienne : son organisation, ou la
 *  personne — quand on peut le savoir. */
export function holderOf(data: Data, machine: Machine): string | null {
  if (machine.org_id) return data.orgs.find((o) => o.id === machine.org_id)?.name ?? "organisation";
  if (!machine.user_id || !data.me || machine.user_id === data.me) return null;
  const p = data.people.find((x) => x.id === machine.user_id);
  return p ? p.name || p.email : null;
}

/**
 * Une lecture qui tient sans `supabase/extras.sql` ni `config.sql` : les
 * colonnes en plus sont demandées, et si la base ne les connaît pas encore, on
 * relit sans la dernière, puis sans l'avant-dernière — l'appli marche comme
 * avant au lieu de s'arrêter sur une erreur. Les plus anciennes d'abord : ce
 * sont celles qu'une base a le plus de chances d'avoir.
 */
async function select(
  table: string,
  base: string,
  extras: string[],
  order: string,
  ascending = true
) {
  for (let n = extras.length; ; n--) {
    const columns = [base, ...extras.slice(0, n)].join(",");
    const got = await supabase.from(table).select(columns).order(order, { ascending });
    // Seulement une colonne inconnue : une panne de réseau doit rester une
    // panne, pas se déguiser en « pas de colonne ».
    if (n === 0 || !got.error || !["42703", "PGRST204"].includes(got.error.code)) return got;
  }
}

/**
 * Une colonne d'une ligne, lue à part parce qu'elle pèse : un document, les
 * notes, une file d'enchaînement. Relue chaque fois que `version` change.
 */
export function useCell<T>(table: string, id: string, column: string, version: string): T | null | undefined {
  const [value, setValue] = useState<T | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void supabase
      .from(table)
      .select(column)
      .eq("id", id)
      .single()
      .then(({ data, error }) => {
        if (!alive) return;
        setValue(error ? null : ((data as unknown as Record<string, unknown> | null)?.[column] as T) ?? null);
      });
    return () => {
      alive = false;
    };
  }, [table, id, column, version]);
  return value;
}

/** Un geste sur un enchaînement : le poste le relaie à la fenêtre du projet. */
export async function chainAct(
  projectId: string,
  payload: {
    action: "send" | "approve" | "cancel" | "retry" | "closeAll" | "resume";
    conversation?: string;
    id?: string;
    text?: string;
    confirm?: boolean;
  }
) {
  const sent = await direct({ kind: "chain", project_id: projectId, payload });
  if (sent !== null) return sent || null;
  const { error } = await supabase
    .from("requests")
    .insert({ project_id: projectId, kind: "chain", payload });
  return error?.message ?? null;
}

/** Une note ajoutée à la fin de `notes.md`, sur le poste. */
export async function addNote(projectId: string, text: string) {
  const sent = await direct({ kind: "note", project_id: projectId, payload: { text } });
  if (sent !== null) return sent || null;
  const { error } = await supabase
    .from("requests")
    .insert({ project_id: projectId, kind: "note", payload: { text } });
  return error?.message ?? null;
}

/**
 * Le fil d'une conversation. À part du reste : il pèse, et on ne le lit que
 * pour la conversation ouverte. Relu chaque fois que la ligne bouge.
 */
export function useThread(id: string, version: string): Item[] | null {
  const [items, setItems] = useState<Item[] | null>(null);
  useEffect(() => {
    let alive = true;
    void supabase
      .from("conversations")
      .select("transcript")
      .eq("id", id)
      .single()
      .then(({ data }) => {
        if (alive) setItems(((data?.transcript as Item[] | null) ?? []) as Item[]);
      });
    return () => {
      alive = false;
    };
  }, [id, version]);
  return items;
}

/** Répond à une permission. Le poste l'applique, puis efface la ligne. */
export async function answer(ask: Ask, optionId: string): Promise<string | null> {
  const project = projectOf(ask.conversation_id);
  if (project) {
    const sent = await direct({
      kind: "answer",
      project_id: project,
      conversation_id: ask.conversation_id,
      payload: { ask: ask.id, answer: optionId },
    });
    if (sent !== null) return sent || null;
  }
  const { error } = await supabase
    .from("asks")
    .update({ answer: optionId, answered_at: new Date().toISOString() })
    .eq("id", ask.id);
  return error?.message ?? null;
}

/**
 * Répond à une question de l'agent — une question, un plan, une publication.
 * Le texte part tel quel à l'agent ; `picked`, l'option prise s'il y en a une.
 */
export async function reply(ask: Ask, text: string, picked: number | null = null) {
  return answer(ask, JSON.stringify({ text, picked }));
}

/** Le plus grand côté d'une image envoyée. Au-delà, l'agent n'y voit pas plus,
 *  et un envoi en 4G attend pour rien. */
const MAX_SIDE = 2048;

/**
 * Une photo de téléphone pèse plusieurs mégaoctets : on la réduit avant de
 * l'envoyer. En JPEG, sauf une capture d'écran déjà légère, gardée telle quelle
 * — le texte d'une capture souffre de la compression.
 */
async function shrink(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size < 1_500_000) return file;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("image illisible"))), "image/jpeg", 0.9)
  );
}

/**
 * Dépose les images dans le seau, sous le dossier du compte — c'est ce que
 * les règles de `supabase/attachments.sql` exigent —, rangées par projet
 * destinataire. Le poste les rapatrie puis les efface.
 */
async function upload(files: File[], projectId: string): Promise<string[]> {
  const { data } = await supabase.auth.getUser();
  if (!data.user) throw new Error("pas connecté");
  const paths: string[] = [];
  for (const f of files) {
    const blob = await shrink(f);
    const ext = blob.type === "image/jpeg" ? "jpg" : (f.name.split(".").pop() ?? "png");
    // `to/<projet>` : c'est à ce chemin que le poste du projet a le droit de
    // venir la chercher quand elle vient de quelqu'un d'autre que son compte
    // (`supabase/access.sql`, `may_fetch_from`).
    const path = `${data.user.id}/to/${projectId}/${crypto.randomUUID()}.${ext}`;
    const { error } = await supabase.storage
      .from("attachments")
      .upload(path, blob, { contentType: blob.type || f.type });
    if (error) throw new Error(error.message);
    paths.push(path);
  }
  return paths;
}

/** Écrit à une conversation. Le poste l'envoie à l'agent dès qu'il le voit. */
export async function send(
  projectId: string,
  conversationId: string | null,
  text: string,
  files: File[] = [],
  /** Un fil à ouvrir sur le poste : son identifiant, tiré ici. */
  fresh?: string,
  /** Le modèle, l'effort à poser avant ce message. */
  config?: Record<string, string>
): Promise<string | null> {
  try {
    const images = await upload(files, projectId);
    const payload = {
      text,
      ...(images.length ? { images } : {}),
      ...(fresh ? { fresh: true, id: fresh } : {}),
      ...(config && Object.keys(config).length ? { config } : {}),
    };
    const sent = await direct({ kind: "message", project_id: projectId, conversation_id: conversationId, payload });
    if (sent !== null) return sent || null;
    const { error } = await supabase.from("requests").insert({
      project_id: projectId,
      conversation_id: conversationId,
      kind: "message",
      payload,
    });
    return error?.message ?? null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** L'identifiant d'un fil ouvert d'ici — même forme que ceux du PC. C'est à
 *  lui qu'on reconnaît le fil une fois que le poste l'a publié. */
export const freshId = () => `c${Date.now().toString(36)}m`;

/**
 * Range une conversation, ou la ressort. Le poste la refuse si elle travaille
 * ou attend une réponse ; PC éteint, la demande attend son retour.
 */
export async function setArchived(conv: { id: string; project_id: string }, archived: boolean) {
  const kind = archived ? "archive" : "unarchive";
  const sent = await direct({ kind, project_id: conv.project_id, conversation_id: conv.id, payload: {} });
  if (sent !== null) return sent || null;
  const { error } = await supabase
    .from("requests")
    .insert({ project_id: conv.project_id, conversation_id: conv.id, kind, payload: {} });
  return error?.message ?? null;
}

/** Retire un échec qu'on a lu. */
export async function dismiss(id: string) {
  await supabase.from("requests").delete().eq("id", id);
}
