import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { prefs, usePrefs } from "./prefs";
import { ipc } from "../ipc";

/**
 * Le compte qui relie ce poste au téléphone.
 *
 * Supabase fait le pont : le téléphone y écrit une demande, ce poste la traite
 * et y écrit la réponse. Les deux ne se parlent jamais en direct — ce qui
 * attend dans la table survit au téléphone qui dort comme au poste fermé.
 *
 * **Il y a un serveur Better Vibes**, et c'est lui qu'on joint par défaut :
 * personne n'a à savoir ce qu'est Supabase pour se connecter. Les préférences
 * peuvent en désigner un autre — l'équipe qui veut sa propre base — et une
 * valeur vide y ramène.
 *
 * La clé publique n'ouvre rien : elle est faite pour être lue, et c'est pour ça
 * qu'elle peut vivre ici.
 *
 * Ici, seulement la connexion. Ce qui passera par le pont viendra ensuite, et
 * ne sera sûr que par les règles par utilisateur côté base : quiconque peut
 * écrire dans ces tables peut faire agir ce poste.
 */
export const URL_KEY = "remoteUrl";
export const ANON_KEY = "remoteKey";

/** Ce poste, pour la base : un identifiant tiré une fois, et un nom. */
export const MACHINE_ID = "remoteMachine";
export const MACHINE_NAME = "remoteMachineName";
/** Les projets en remote control : une liste d'identifiants, en JSON. Du
 *  poste et de la personne — un collègue qui clone le dépôt ne doit pas se
 *  retrouver pilotable. */
export const PROJECTS = "remoteProjects";

export function enabledProjects(raw: string | undefined): string[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const SERVER_URL = "https://slznvxjozohgifivctmm.supabase.co";
export const SERVER_KEY = "sb_publishable_qA_W5J8dPn5p4NNJsCrvrw_Iat2dVub";

/** Le serveur visé : celui des préférences, sinon le nôtre. Les deux vont
 *  ensemble — une URL sans sa clé n'ouvre rien. */
function target(url: string | undefined, key: string | undefined) {
  const u = url?.trim() ?? "";
  const k = key?.trim() ?? "";
  return u && k ? { url: u, key: k } : { url: SERVER_URL, key: SERVER_KEY };
}

/** `null` : pas connecté. */
let email: string | null = null;
/** La session a-t-elle été relue ? Sans ça, « pas connecté » clignote au
 *  démarrage alors que la session attend dans le stockage. */
let ready = false;
const listeners = new Set<() => void>();

let client: SupabaseClient | null = null;
/** Ce à quoi `client` est branché : changer l'un des deux le refait. */
let built = "";

function emit() {
  listeners.forEach((l) => l());
}

function get(): SupabaseClient | null {
  const { url, key } = target(prefs.get(URL_KEY), prefs.get(ANON_KEY));
  if (client && built === `${url}\n${key}`) return client;

  built = `${url}\n${key}`;
  let mine: SupabaseClient;
  try {
    mine = createClient(url, key, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        // Une session par serveur : celle de l'un, présentée à l'autre,
        // serait refusée au mieux.
        storageKey: `better-vibes.remote:${url}`,
      },
    });
  } catch {
    // Une URL mal formée : on le dira à la connexion, pas en cassant l'écran.
    client = null;
    return null;
  }
  client = mine;
  ready = false;
  email = null;
  emit();
  mine.auth.onAuthStateChange((event, session) => {
    // Un client remplacé entre-temps n'a plus voix au chapitre.
    if (client !== mine) return;
    email = session?.user.email ?? null;
    ready = true;
    emit();
    // Se connecter annonce le poste tout de suite, sans attendre le battement.
    // Hors du rappel : Supabase y tient un verrou que nos requêtes attendraient.
    if (event === "SIGNED_IN") setTimeout(() => void sync(), 0);
  });
  return client;
}

/** Le nom affiché du poste : celui choisi, sinon celui de la machine. */
async function machineName(p: Record<string, string>): Promise<string> {
  if (p[MACHINE_NAME]?.trim()) return p[MACHINE_NAME].trim();
  const host = await invoke<string>("host_name").catch(() => "");
  return host || "PC";
}

/**
 * L'identifiant du poste, tiré à la première annonce.
 *
 * Sous verrou : deux fenêtres qui s'annoncent ensemble en tireraient deux, et
 * le poste apparaîtrait en double sur le téléphone.
 */
async function machineId(): Promise<string> {
  return navigator.locks.request("better-vibes.remote.id", async () => {
    await prefs.settled();
    const p = await invoke<Record<string, string>>("prefs_read");
    if (p[MACHINE_ID]) return p[MACHINE_ID];
    const id = crypto.randomUUID();
    prefs.write(MACHINE_ID, id);
    await prefs.settled();
    return id;
  });
}

/**
 * Dit à la base où en est ce poste : présent, sous quel nom, avec quels
 * projets. Tout est upsert ou effacement : le rejouer ne coûte rien, et c'est
 * ce qui permet de l'appeler de n'importe quelle fenêtre.
 */
async function sync(): Promise<void> {
  const c = get();
  if (!c) return;
  const { data } = await c.auth.getSession();
  if (!data.session) return;

  // Relu sur le disque et pas dans cette fenêtre : le réglage a pu changer
  // dans une autre.
  await prefs.settled();
  const p = await invoke<Record<string, string>>("prefs_read");
  const id = await machineId();

  const machine = await c.from("machines").upsert({
    id,
    name: await machineName(p),
    last_seen: new Date().toISOString(),
  });
  if (machine.error) {
    console.warn("[remote] machine", machine.error.message);
    return;
  }

  const on = enabledProjects(p[PROJECTS]);
  const all = await ipc.listProjects().catch(() => []);
  const rows = all
    .filter((x) => on.includes(x.id))
    .map((x) => ({
      machine_id: id,
      local_id: x.id,
      name: x.name,
      updated_at: new Date().toISOString(),
    }));
  if (rows.length) {
    const up = await c.from("projects").upsert(rows, { onConflict: "machine_id,local_id" });
    if (up.error) console.warn("[remote] projects", up.error.message);
  }

  // Ce qui n'est plus activé part de la base, et la cascade emporte le reste.
  let gone = c.from("projects").delete().eq("machine_id", id);
  const kept = rows.map((r) => r.local_id);
  if (kept.length) gone = gone.not("local_id", "in", inList(kept));
  const del = await gone;
  if (del.error) console.warn("[remote] projects", del.error.message);

  await syncConversations(c, id);
}

/** Ce qui s'écrit du même geste que `inList` de PostgREST : `("a","b")`. */
const inList = (ids: string[]) => `(${ids.map((k) => JSON.stringify(k)).join(",")})`;

/**
 * Une conversation du poste, telle que la base la connaît.
 *
 * Les événements de l'agent ne nomment que la conversation, jamais le projet :
 * c'est cette table qui les ramène à leur ligne.
 */
export interface Link {
  /** Le projet, côté poste. */
  project: string;
  /** La ligne dans `conversations`. */
  row: string;
}
export const links = new Map<string, Link>();
/** La ligne d'un projet dans la base → son identifiant sur le poste. Pour un
 *  fil qu'on ouvre depuis le téléphone, qui ne nomme encore que son projet. */
export const projectRows = new Map<string, string>();

/** Ce qu'on ne publie pas : les notes, un document, un enchaînement. Seuls les
 *  fils où parle un agent ont quelque chose à dire au téléphone. */
const NOT_AGENT = new Set(["notes", "doc", "chain"]);

interface LocalConversation {
  id: string;
  title: string;
  kind: string;
  pending: boolean;
}

/**
 * Les conversations des projets activés.
 *
 * Seulement le titre : l'état et la dernière réponse ne sont connus que de la
 * fenêtre qui écoute l'agent (`bridge.ts`), et un upsert d'ici les écraserait.
 */
async function syncConversations(c: SupabaseClient, machine: string) {
  const projects = await c.from("projects").select("id,local_id").eq("machine_id", machine);
  if (projects.error) {
    console.warn("[remote] conversations", projects.error.message);
    return;
  }

  const next = new Map<string, Link>();
  projectRows.clear();
  for (const p of projects.data) projectRows.set(p.id, p.local_id);
  for (const p of projects.data) {
    const list = await invoke<LocalConversation[]>("conversations_list", {
      projectId: p.local_id,
    }).catch(() => [] as LocalConversation[]);
    const rows = list
      .filter((x) => !x.pending && !NOT_AGENT.has(x.kind))
      .map((x) => ({ project_id: p.id, local_id: x.id, title: x.title }));

    if (rows.length) {
      const up = await c
        .from("conversations")
        .upsert(rows, { onConflict: "project_id,local_id" })
        .select("id,local_id");
      if (up.error) console.warn("[remote] conversations", up.error.message);
      for (const r of up.data ?? []) next.set(r.local_id, { project: p.local_id, row: r.id });
    }

    let gone = c.from("conversations").delete().eq("project_id", p.id);
    if (rows.length) gone = gone.not("local_id", "in", inList(rows.map((r) => r.local_id)));
    const del = await gone;
    if (del.error) console.warn("[remote] conversations", del.error.message);
  }

  links.clear();
  next.forEach((v, k) => links.set(k, v));
}

/** La présence : un battement par minute, `last_seen` repoussé. */
const BEAT = 60_000;
let started = false;

export const remote = {
  client: get,
  sync,

  /**
   * Lance le battement — **une seule fenêtre le porte**. Le verrou est tenu
   * tant qu'elle vit ; fermée, une autre le prend. Sans ça, chaque fenêtre
   * ouverte multiplierait les écritures pour dire la même chose.
   */
  start: () => {
    if (started) return;
    started = true;
    void navigator.locks.request("better-vibes.remote.beat", () => {
      void sync();
      setInterval(() => void sync(), BEAT);
      return new Promise<never>(() => {});
    });
  },

  /** Active ou coupe un projet, puis le dit tout de suite à la base. */
  toggle: (projectId: string, on: boolean) => {
    const list = enabledProjects(prefs.get(PROJECTS)).filter((x) => x !== projectId);
    if (on) list.push(projectId);
    prefs.write(PROJECTS, list.length ? JSON.stringify(list) : "");
    void sync();
  },

  rename: (name: string) => {
    prefs.write(MACHINE_NAME, name);
  },

  signIn: async (address: string, password: string) => {
    const c = get();
    if (!c) throw new Error("Adresse du serveur invalide.");
    const { error } = await c.auth.signInWithPassword({ email: address.trim(), password });
    if (error) throw error;
  },

  signOut: async () => {
    await get()?.auth.signOut();
  },
};

function watch(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export interface RemoteState {
  /** La session a été relue : `email` dit vrai. */
  ready: boolean;
  email: string | null;
}

export function useRemote(): RemoteState {
  const p = usePrefs();
  // Construit dès l'ouverture, et refait si le serveur change : c'est lui qui
  // relit la session gardée. Hors du rendu — il prévient ses abonnés en
  // naissant.
  useEffect(() => {
    get();
  }, [p[URL_KEY], p[ANON_KEY]]);
  const r = useSyncExternalStore(watch, () => ready);
  const e = useSyncExternalStore(watch, () => email);
  return { ready: r, email: e };
}
