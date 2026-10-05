import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { prefs } from "./prefs";
import { MACHINE_ID, remote, useRemote } from "./remote";

/**
 * **Ce que l'extérieur envoie à un projet**, en attendant qu'on le trie.
 *
 * Un outil (le dashboard d'un client, le poste d'un collègue) appelle le
 * webhook (`supabase/functions/inbox`) avec son jeton ; la demande arrive dans
 * la table `inbox`, et d'ici dans l'onglet d'enchaînement par le direct de
 * Supabase. Poste fermé, elle attend dans la base.
 *
 * **Rien ne part tout seul.** Le texte vient d'ailleurs et finirait devant un
 * agent qui agit sans demander : la demande s'ouvre sur sa conversation, posée
 * dans le champ, et c'est l'humain qui l'envoie — ou la réécrit.
 *
 * L'expéditeur ne reçoit rien : il relit l'état par le même webhook
 * (`GET ?id=`). `done` ne s'écrit qu'à la main, avec le mot qu'on lui laisse.
 */
export interface InboxItem {
  id: string;
  sender: string;
  external_id: string;
  kind: "task" | "capture";
  title: string;
  body: string;
  status: "pending" | "accepted" | "rejected" | "done";
  message: string;
  task_id: string | null;
  created_at: string;
}

export interface Sender {
  id: string;
  name: string;
  created_at: string;
}

const machine = () => prefs.get(MACHINE_ID) ?? "";

async function list(projectId: string): Promise<InboxItem[]> {
  const c = remote.client();
  const m = machine();
  if (!c || !m) return [];
  const { data } = await c.auth.getSession();
  const uid = data.session?.user.id;
  if (!uid) return [];
  // Ce qui est adressé à ce projet, et ce qu'un membre de l'organisation m'a
  // écrit à moi — sans projet, donc visible depuis chacun des miens. Mes
  // propres envois sont lisibles aussi (`select sent`) : `user_id` les écarte.
  const r = await c
    .from("inbox")
    .select("id,sender,external_id,kind,title,body,status,message,task_id,created_at")
    .eq("user_id", uid)
    .or(`and(machine_id.eq.${m},local_id.eq."${projectId}"),local_id.is.null`)
    .in("status", ["pending", "accepted"])
    .order("created_at");
  // Sans `supabase/inbox.sql`, la table n'existe pas : l'inbox reste vide.
  if (r.error) {
    console.warn("[inbox]", r.error.message);
    return [];
  }
  return r.data as InboxItem[];
}

async function set(id: string, patch: Partial<InboxItem>) {
  const c = remote.client();
  if (!c) throw new Error("Pas connecté.");
  const r = await c
    .from("inbox")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (r.error) throw new Error(r.error.message);
}

export const inbox = {
  accepted: (id: string) => set(id, { status: "accepted" }),
  rejected: (id: string, message = "") => set(id, { status: "rejected", message }),
  done: (id: string, message = "") => set(id, { status: "done", message }),

  /** Une capture va **à la fin** des notes du projet — même geste qu'une note
   *  venue du téléphone (`work.onNote`). */
  async toNotes(projectId: string, item: InboxItem) {
    const text = [item.title, item.body].filter(Boolean).join("\n\n");
    const now = await invoke<string>("read_notes", { id: projectId });
    const added = `${text}\n\n_— de ${item.sender}_`;
    const next = `${now.trimEnd()}${now.trim() ? "\n\n" : ""}${added}\n`;
    await invoke("write_notes", { id: projectId, content: next });
    await emit("notes://changed", { projectId, added });
  },
};

/**
 * Ce qui attend ou est en route pour ce projet. Relu à chaque changement de la
 * table plutôt que recousu ligne à ligne : une inbox se compte en unités.
 */
export function useInbox(projectId: string): InboxItem[] {
  const [items, setItems] = useState<InboxItem[]>([]);
  // Se connecter refait le client : on se réabonne avec lui.
  const { email } = useRemote();

  useEffect(() => {
    const c = remote.client();
    let alive = true;
    const reload = () => void list(projectId).then((x) => alive && setItems(x));
    reload();
    if (!c) return () => void (alive = false);
    // Tout ce qui bouge dans l'inbox du compte : les règles RLS ne laissent
    // passer que nos lignes, et un message de personne à personne n'a pas de
    // projet sur lequel filtrer. Un nom par abonnement : deux fenêtres du même
    // projet en tiennent chacune un, et Supabase confond deux canaux de même nom.
    const channel = c
      .channel(`inbox:${projectId}:${crypto.randomUUID()}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "inbox" }, reload)
      .subscribe();
    return () => {
      alive = false;
      void channel.unsubscribe();
    };
  }, [projectId, email]);

  return items;
}

/** Un jeton : 32 octets au hasard, lisibles dans une URL. */
function token() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Les expéditeurs d'un projet : un jeton chacun. La base n'en garde que
 * l'empreinte — l'URL se montre une fois, à la création.
 */
export const senders = {
  async list(projectId: string): Promise<Sender[]> {
    const c = remote.client();
    const m = machine();
    if (!c || !m) return [];
    const r = await c
      .from("inbox_senders")
      .select("id,name,created_at")
      .eq("machine_id", m)
      .eq("local_id", projectId)
      .order("created_at");
    if (r.error) {
      console.warn("[inbox]", r.error.message);
      return [];
    }
    return r.data as Sender[];
  },

  /** Rend l'URL du webhook, à copier tout de suite : on ne saura plus la redire. */
  async add(projectId: string, name: string): Promise<string> {
    const c = remote.client();
    const m = machine();
    if (!c || !m) throw new Error("Pas connecté.");
    const secret = token();
    const r = await c.from("inbox_senders").insert({
      machine_id: m,
      local_id: projectId,
      name: name.trim(),
      token_hash: await sha256(secret),
    });
    if (r.error) throw new Error(r.error.message);
    return `${remote.url()}/functions/v1/inbox?t=${secret}`;
  },

  async revoke(id: string) {
    const c = remote.client();
    if (!c) return;
    const r = await c.from("inbox_senders").delete().eq("id", id);
    if (r.error) throw new Error(r.error.message);
  },
};

/** Le fil d'une demande : le sien, comme une tâche a le sien. */
export const inboxThread = (itemId: string) => `inbox:${itemId}`;

/**
 * Ce qu'on pose dans le champ du fil : la demande, telle qu'elle est arrivée,
 * dans le format du brouillon (l'état sérialisé de l'éditeur). Une ligne, un
 * paragraphe.
 */
export function draftOf(item: InboxItem): string {
  const lines = [
    `Demande de ${item.sender} : ${item.title}`,
    ...(item.body ? ["", ...item.body.split(/\r?\n/)] : []),
  ];
  const paragraph = (text: string) => ({
    children: text
      ? [{ detail: 0, format: 0, mode: "normal", style: "", text, type: "text", version: 1 }]
      : [],
    direction: "ltr",
    format: "",
    indent: 0,
    type: "paragraph",
    version: 1,
    textFormat: 0,
    textStyle: "",
  });
  return JSON.stringify({
    root: {
      children: lines.map(paragraph),
      direction: "ltr",
      format: "",
      indent: 0,
      type: "root",
      version: 1,
    },
  });
}
