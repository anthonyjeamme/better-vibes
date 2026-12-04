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
/** Le compte à qui l'identifiant appartient dans la base. Un autre compte ne
 *  peut pas réécrire la ligne d'un poste qui n'est pas le sien : changer de
 *  compte, c'est tirer un nouvel identifiant. */
const MACHINE_OWNER = "remoteMachineOwner";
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

/** Le nom de l'organisation à qui ce poste appartient, quand il a été appairé
 *  (`remote.pair`) : il ne tourne alors sous le compte de personne. */
export const MACHINE_ORG = "remoteMachineOrg";

/**
 * Le compte d'une machine d'organisation, créé par l'appairage
 * (`supabase/functions/pair`). Pas une personne : pas d'organisations à lui,
 * pas d'inbox, personne à qui écrire.
 */
export const isMachineAccount = (address: string | null | undefined) =>
  !!address && address.endsWith("@machines.better-vibes.invalid");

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
 * L'identifiant du poste pour ce compte, tiré à la première annonce, et à
 * nouveau quand le compte change ou que la base refuse l'ancien (`fresh`).
 *
 * Sous verrou : deux fenêtres qui s'annoncent ensemble en tireraient deux, et
 * le poste apparaîtrait en double sur le téléphone.
 */
async function machineId(owner: string, fresh = false): Promise<string> {
  return navigator.locks.request("better-vibes.remote.id", async () => {
    await prefs.settled();
    const p = await invoke<Record<string, string>>("prefs_read");
    const known = p[MACHINE_ID];
    // Un identifiant d'avant `MACHINE_OWNER` est adopté : si la base le
    // refuse, `fresh` en tirera un autre.
    if (known && !fresh && (!p[MACHINE_OWNER] || p[MACHINE_OWNER] === owner)) {
      if (!p[MACHINE_OWNER]) {
        prefs.write(MACHINE_OWNER, owner);
        await prefs.settled();
      }
      return known;
    }
    const id = crypto.randomUUID();
    prefs.write(MACHINE_ID, id);
    prefs.write(MACHINE_OWNER, owner);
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
  const owner = data.session.user.id;
  let id = await machineId(owner);

  const name = await machineName(p);
  const announce = () =>
    c.from("machines").upsert({ id, name, last_seen: new Date().toISOString() });
  let machine = await announce();
  // 42501 : la ligne existe sous un autre compte, que les règles nous
  // interdisent de réécrire. Ce poste repart sous un nouvel identifiant.
  if (machine.error?.code === "42501") {
    id = await machineId(owner, true);
    machine = await announce();
  }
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
  /** Ce qu'est l'onglet : `""` un fil d'agent, `chain`, `doc`. */
  kind: string;
}
export const links = new Map<string, Link>();
/** La ligne d'un projet dans la base → son identifiant sur le poste. Pour un
 *  fil qu'on ouvre depuis le téléphone, qui ne nomme encore que son projet. */
export const projectRows = new Map<string, string>();

/**
 * Ce que le téléphone sait montrer : un fil d'agent (`""`), un enchaînement,
 * un document. L'onglet des notes n'y est pas — les notes sont celles du
 * projet, publiées avec lui.
 */
const SHOWN = new Set(["", "chain", "doc"]);

interface LocalConversation {
  id: string;
  title: string;
  kind: string;
  pending: boolean;
  doc: string;
}

/** Un document plus long est coupé : c'est une lecture sur téléphone. */
const DOC_MAX = 200_000;

/**
 * Ce qui a déjà été publié, pour ne réécrire que ce qui a changé : le
 * battement passe chaque minute, et un document ou des notes renvoyés à chaque
 * fois réveilleraient le téléphone pour rien.
 */
const published = new Map<string, string>();

async function publishOnce(key: string, value: string, write: () => PromiseLike<{ error: unknown }>) {
  if (published.get(key) === value) return;
  const r = await write();
  // Sans `supabase/extras.sql`, la colonne n'existe pas : on le dit une fois,
  // et le reste de la synchronisation continue.
  if (r.error) console.warn("[remote]", key, r.error);
  else published.set(key, value);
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
    const shown = list.filter((x) => !x.pending && SHOWN.has(x.kind));
    const rows = shown.map((x) => ({ project_id: p.id, local_id: x.id, title: x.title }));

    if (rows.length) {
      const up = await c
        .from("conversations")
        .upsert(rows, { onConflict: "project_id,local_id" })
        .select("id,local_id");
      if (up.error) console.warn("[remote] conversations", up.error.message);
      const kindOf = new Map(shown.map((x) => [x.id, x.kind]));
      for (const r of up.data ?? [])
        next.set(r.local_id, { project: p.local_id, row: r.id, kind: kindOf.get(r.local_id) ?? "" });

      // La nature de l'onglet, à part : sans `extras.sql`, la colonne manque,
      // et ce qui précède ne doit pas tomber avec elle.
      const kinds = shown.map((x) => ({
        project_id: p.id,
        local_id: x.id,
        title: x.title,
        kind: x.kind,
      }));
      await publishOnce(`kinds:${p.id}`, JSON.stringify(kinds), () =>
        c.from("conversations").upsert(kinds, { onConflict: "project_id,local_id" })
      );
    }

    // Les documents ouverts en onglet : leur texte, pour les lire d'ici.
    for (const x of shown.filter((x) => x.kind === "doc" && x.doc)) {
      const row = next.get(x.id)?.row;
      if (!row) continue;
      const d = await invoke<{ text: string }>("document_read", {
        projectId: p.local_id,
        path: x.doc,
      }).catch(() => null);
      if (!d) continue;
      const text = d.text.slice(0, DOC_MAX);
      await publishOnce(`doc:${row}`, text, () =>
        c.from("conversations").update({ doc: text, updated_at: new Date().toISOString() }).eq("id", row)
      );
    }

    // Les notes du projet.
    const notes = await invoke<string>("read_notes", { id: p.local_id }).catch(() => null);
    if (notes !== null) {
      await publishOnce(`notes:${p.id}`, notes, () =>
        c.from("projects").update({ notes }).eq("id", p.id)
      );
    }

    // Les commandes déclarées (`.better-vibes/commands.json`) : le connecteur
    // vocal les liste, même PC éteint. Ce n'est qu'un affichage : le poste
    // relit le fichier avant d'en lancer une.
    // Sans `run` ni `dir` : la ligne lancée ne quitte pas le poste.
    const commands = await invoke<Record<string, unknown>[]>("commands_read", {
      projectId: p.local_id,
    })
      .then((l) =>
        l.map(({ id, name, description, params, timeoutSecs }) => ({
          id,
          name,
          description,
          params,
          timeoutSecs,
        }))
      )
      .catch(() => null);
    if (commands !== null) {
      await publishOnce(`commands:${p.id}`, JSON.stringify(commands), () =>
        c.from("projects").update({ commands }).eq("id", p.id)
      );
    }

    let gone = c.from("conversations").delete().eq("project_id", p.id);
    if (rows.length) gone = gone.not("local_id", "in", inList(rows.map((r) => r.local_id)));
    const del = await gone;
    if (del.error) console.warn("[remote] conversations", del.error.message);
  }

  const added = [...next.keys()].filter((k) => !links.has(k));
  links.clear();
  next.forEach((v, k) => links.set(k, v));
  if (added.length) linkedListeners.forEach((l) => l(added));
}

const linkedListeners = new Set<(added: string[]) => void>();
/** Les conversations qui viennent d'entrer dans `links`, à chaque synchronisation
 *  de cette fenêtre. */
export function onLinked(l: (added: string[]) => void): () => void {
  linkedListeners.add(l);
  return () => void linkedListeners.delete(l);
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

  /** Le serveur joint en ce moment : l'adresse du webhook de l'inbox en part. */
  url: () => target(prefs.get(URL_KEY), prefs.get(ANON_KEY)).url,

  rename: (name: string) => {
    prefs.write(MACHINE_NAME, name);
  },

  signIn: async (address: string, password: string) => {
    const c = get();
    if (!c) throw new Error("Adresse du serveur invalide.");
    const { error } = await c.auth.signInWithPassword({ email: address.trim(), password });
    if (error) throw error;
  },

  /**
   * **Faire de ce poste une machine d'organisation.** Un admin tire un code
   * sur le site ; on le tape ici une fois. La fonction `pair` l'échange contre
   * un compte propre à la machine, sous lequel elle se connecte : elle ne
   * dépend plus du compte de personne, et l'organisation peut la révoquer.
   *
   * Le mot de passe n'est gardé nulle part : la session se renouvelle seule.
   * Perdue, on appaire à nouveau — un code neuf, une identité neuve.
   */
  pair: async (code: string) => {
    const c = get();
    if (!c) throw new Error("Adresse du serveur invalide.");
    const { url, key } = target(prefs.get(URL_KEY), prefs.get(ANON_KEY));
    await prefs.settled();
    const name = await machineName(await invoke<Record<string, string>>("prefs_read"));
    const res = await fetch(`${url}/functions/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
      body: JSON.stringify({ code: code.trim(), name }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      email?: string;
      password?: string;
      org_name?: string;
      error?: string;
    };
    if (!res.ok || !body.email || !body.password) {
      throw new Error(body.error ?? `Appairage refusé (${res.status}).`);
    }
    prefs.write(MACHINE_ORG, body.org_name ?? "");
    const { error } = await c.auth.signInWithPassword({ email: body.email, password: body.password });
    if (error) throw error;
  },

  signOut: async () => {
    await get()?.auth.signOut();
    prefs.write(MACHINE_ORG, "");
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
