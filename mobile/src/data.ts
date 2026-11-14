import { useEffect, useState } from "react";
import {
  supabase,
  type Ask,
  type Conversation,
  type Item,
  type Machine,
  type RemoteProject,
  type Request,
} from "./supabase";

export interface Data {
  machines: Machine[];
  projects: RemoteProject[];
  conversations: Conversation[];
  asks: Ask[];
  requests: Request[];
}

const TABLES = ["machines", "projects", "conversations", "asks", "requests"] as const;

/**
 * Tout ce que le compte voit, tenu à jour.
 *
 * Tout d'un bloc plutôt qu'écran par écran : c'est petit — quelques postes,
 * quelques projets, leurs fils — et un seul abonnement suffit alors pour que
 * chaque écran dise vrai.
 */
export function useData(): { data: Data | null; error: string | null; now: number } {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const [m, p, c, a, r] = await Promise.all([
        supabase.from("machines").select("id,name,last_seen").order("name"),
        select("projects", "id,machine_id,local_id,name", ["live"], "name"),
        select(
          "conversations",
          "id,project_id,local_id,title,state,last_reply,activity,updated_at",
          ["kind", "config"],
          "updated_at",
          false
        ),
        supabase
          .from("asks")
          .select("id,conversation_id,question,options,answer")
          .order("created_at"),
        supabase
          .from("requests")
          .select("id,kind,project_id,conversation_id,payload,status,result")
          .order("created_at"),
      ]);
      if (!alive) return;
      const failed = m.error ?? p.error ?? c.error ?? a.error ?? r.error;
      if (failed) {
        setError(failed.message);
        return;
      }
      setError(null);
      setData({
        machines: m.data ?? [],
        projects: ((p.data ?? []) as unknown as RemoteProject[]).map((x) => ({ ...x, live: !!x.live })),
        conversations: ((c.data ?? []) as unknown as Conversation[]).map((x) => ({ ...x, kind: x.kind ?? "" })),
        asks: (a.data ?? []) as Ask[],
        requests: (r.data ?? []) as Request[],
      });
      setNow(Date.now());
    };
    void load();

    // Le direct : n'importe quel changement relit tout. À cette taille, c'est
    // plus sûr que de rapiécer l'état ligne par ligne.
    let channel = supabase.channel("data");
    for (const table of TABLES) {
      channel = channel.on("postgres_changes", { event: "*", schema: "public", table }, () =>
        void load()
      );
    }
    channel.subscribe();

    // « En ligne » dépend de l'heure qu'il est, pas seulement des données.
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    // Revenir sur l'appli après l'avoir quittée : le direct a pu se couper.
    const back = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", back);

    return () => {
      alive = false;
      void supabase.removeChannel(channel);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  return { data, error, now };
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
  const { error } = await supabase
    .from("requests")
    .insert({ project_id: projectId, kind: "chain", payload });
  return error?.message ?? null;
}

/** Une note ajoutée à la fin de `notes.md`, sur le poste. */
export async function addNote(projectId: string, text: string) {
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
 * les règles de `supabase/attachments.sql` exigent. Le poste les rapatrie puis
 * les efface.
 */
async function upload(files: File[]): Promise<string[]> {
  const { data } = await supabase.auth.getUser();
  if (!data.user) throw new Error("pas connecté");
  const paths: string[] = [];
  for (const f of files) {
    const blob = await shrink(f);
    const ext = blob.type === "image/jpeg" ? "jpg" : (f.name.split(".").pop() ?? "png");
    const path = `${data.user.id}/${crypto.randomUUID()}.${ext}`;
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
    const images = await upload(files);
    const { error } = await supabase.from("requests").insert({
      project_id: projectId,
      conversation_id: conversationId,
      kind: "message",
      payload: {
        text,
        ...(images.length ? { images } : {}),
        ...(fresh ? { fresh: true, id: fresh } : {}),
        ...(config && Object.keys(config).length ? { config } : {}),
      },
    });
    return error?.message ?? null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** L'identifiant d'un fil ouvert d'ici — même forme que ceux du PC. C'est à
 *  lui qu'on reconnaît le fil une fois que le poste l'a publié. */
export const freshId = () => `c${Date.now().toString(36)}m`;

/** Retire un échec qu'on a lu. */
export async function dismiss(id: string) {
  await supabase.from("requests").delete().eq("id", id);
}
