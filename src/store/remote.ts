import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit as say, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { prefs, usePrefs } from "./prefs";
import { ipc } from "../ipc";
import { SameSay } from "../lib/sameSay";
import { guardFetch, localDeadStore } from "../lib/deadSession";
import {
  planConversations,
  planProjects,
  type Columns,
  type HadConversation,
  type HadProject,
} from "../lib/syncDiff";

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

/**
 * **Une seule session, tenue par le service.**
 *
 * La fenêtre de service a sa propre mémoire de navigateur : elle vit dans un
 * autre programme que les fenêtres qu'on voit (`src-tauri/src/link.rs`), et
 * deux programmes ne partagent pas la leur de façon fiable. La session du
 * compte ne peut donc plus être « ce que toutes les fenêtres lisent au même
 * endroit ».
 *
 * C'est le service qui la tient et qui la renouvelle ; les fenêtres en
 * reçoivent une copie, par des événements qui ne quittent pas la machine :
 *
 *   - `session://hello` — une fenêtre s'ouvre et dit ce qu'elle a gardé. Le
 *     service répond par la sienne ; s'il n'en a pas, il adopte celle-là
 *     (c'est ainsi qu'une installation d'avant garde sa connexion) ;
 *   - `session://is`    — le service dit la session en cours, ou qu'il n'y en
 *     a plus. Les fenêtres s'y conforment ;
 *   - `session://set`   — on vient de se connecter dans une fenêtre, ou elle
 *     a dû renouveler le jeton : le service adopte ;
 *   - `session://out`   — on s'est déconnecté dans une fenêtre.
 *
 * **Un seul renouvelle.** Un jeton de renouvellement ne sert qu'une fois ; si
 * deux copies de la session le rejouaient chacune de son côté, le serveur y
 * verrait un vol et fermerait tout. Les fenêtres ne renouvellent donc pas
 * d'elles-mêmes, et quand l'une y est forcée, elle le dit aussitôt.
 *
 * **Une fenêtre ne garde rien sur le disque.** Une copie gardée vieillit
 * pendant que le service renouvelle la sienne ; rouverte des jours plus tard,
 * la fenêtre présenterait un jeton déjà rejoué — exactement ce que le serveur
 * prend pour un vol. Sa copie vit donc le temps de la fenêtre, et elle la
 * redemande en s'ouvrant.
 */
const isService = getCurrentWindow().label === "service";

interface Tokens {
  access_token: string;
  refresh_token: string;
}

const tokensOf = (s: { access_token: string; refresh_token: string } | null): Tokens | null =>
  s ? { access_token: s.access_token, refresh_token: s.refresh_token } : null;

/**
 * La session d'avant, quand toutes les fenêtres la lisaient au même endroit :
 * elle est encore dans la mémoire des fenêtres après la mise à jour, et le
 * service, qui vient de recevoir la sienne, n'a rien. La première fenêtre la
 * lui tend (`session://hello`) ; il l'adopte, et on l'efface d'ici.
 */
const legacyKey = () => `better-vibes.remote:${target(prefs.get(URL_KEY), prefs.get(ANON_KEY)).url}`;
function legacy(): Tokens | null {
  try {
    const v = JSON.parse(localStorage.getItem(legacyKey()) ?? "null") as Partial<Tokens> | null;
    return v?.access_token && v.refresh_token
      ? { access_token: v.access_token, refresh_token: v.refresh_token }
      : null;
  } catch {
    return null;
  }
}

/** Le jeton de renouvellement reçu de l'autre côté : ce qu'on vient d'adopter
 *  ne doit pas repartir comme une nouvelle. */
let adopted = "";
/** Une fenêtre a-t-elle déjà entendu le service ? Sinon elle redemande. */
let heard = false;
/** A-t-on tendu au service la session d'avant ? Alors il l'a vue, quoi qu'il
 *  en ait fait, et on peut l'effacer d'ici. */
let offered = false;

async function adopt(c: SupabaseClient, t: Tokens | null) {
  // Un jeton déjà refusé par le serveur ne se réadopte pas : c'est ce qui
  // faisait boucler un poste dont la session était morte.
  if (t && dead.has(t.refresh_token)) t = null;
  const { data } = await c.auth.getSession();
  if (!t) {
    if (data.session) await c.auth.signOut({ scope: "local" });
    return;
  }
  if (data.session?.refresh_token === t.refresh_token) return;
  adopted = t.refresh_token;
  const r = await c.auth.setSession(t);
  if (r.error) console.warn("[remote] session", r.error.message);
}

let relaying = false;
function relay() {
  if (relaying) return;
  relaying = true;
  if (isService) {
    void listen<Tokens | null>("session://hello", async (e) => {
      const c = get();
      if (!c) return;
      const { data } = await c.auth.getSession();
      if (!data.session && e.payload) await adopt(c, e.payload);
      const now = (await c.auth.getSession()).data.session;
      await say("session://is", tokensOf(now));
    });
    void listen<Tokens>("session://set", (e) => {
      const c = get();
      if (c && e.payload) void adopt(c, e.payload);
    });
    // Local : se déconnecter de ce poste ne déconnecte pas le téléphone ni les
    // autres postes du même compte (une déconnexion « globale » révoque toutes
    // les sessions du compte, et laissait les autres appareils en boucle).
    void listen("session://out", () => void get()?.auth.signOut({ scope: "local" }));
    // Une fenêtre a changé ce que le poste publie (projet coché, nom) : c'est
    // le service qui l'annonce, lui seul tient l'identité du poste.
    void listen("remote://sync", () => void sync());
    return;
  }
  void listen<Tokens | null>("session://is", (e) => {
    heard = true;
    if (!e.payload && wasExpired() !== expired) {
      expired = wasExpired();
      emit();
    }
    // Le service tient une session, ou a vu celle qu'on gardait d'avant : elle
    // n'a plus de raison d'être ici. Tant qu'on ne la lui a pas tendue, on la
    // garde — c'est peut-être la seule copie.
    if (e.payload || offered) {
      try {
        localStorage.removeItem(legacyKey());
      } catch {
        /* rien à effacer */
      }
    }
    const c = get();
    if (c) {
      void adopt(c, e.payload).finally(() => {
        ready = true;
        emit();
      });
    }
  });
  // Sans réponse — pas de service, ou trop lent —, on finit par montrer ce
  // qu'on sait : rien.
  setTimeout(() => {
    if (ready) return;
    ready = true;
    emit();
  }, 8_000);
  // Le service peut ne pas être encore prêt à répondre : on redemande.
  const hello = async (tries: number) => {
    if (heard || tries <= 0) return;
    // Les réglages d'abord : c'est d'eux qu'on sait quel serveur, donc sous
    // quel nom la session d'avant est rangée.
    await prefs.whenReady();
    const c = get();
    if (c) {
      const mine = tokensOf((await c.auth.getSession()).data.session);
      let old = mine ? null : legacy();
      if (old && dead.has(old.refresh_token)) {
        old = null;
        try {
          localStorage.removeItem(legacyKey());
        } catch {
          /* rien à effacer */
        }
      }
      if (old) offered = true;
      await say("session://hello", mine ?? old);
    }
    setTimeout(() => void hello(tries - 1), 3_000);
  };
  void hello(10);
}

/** `null` : pas connecté. */
let email: string | null = null;

/**
 * La session est morte côté serveur (`lib/deadSession.ts`) : déconnectée
 * ailleurs, révoquée, jeton déjà utilisé. On ne la redemande plus ; on se
 * déconnecte ici, proprement, et l'écran du compte dit pourquoi.
 */
let expired = false;
const EXPIRED_KEY = "better-vibes.session-expired";
/** Partagé entre le service et ses fenêtres (même stockage) : la fenêtre qui
 *  montre le compte dit pourquoi on est déconnecté. */
function setExpired(on: boolean) {
  expired = on;
  try {
    if (on) localStorage.setItem(EXPIRED_KEY, "1");
    else localStorage.removeItem(EXPIRED_KEY);
  } catch {
    /* stockage indisponible : cette fenêtre seule le saura */
  }
  emit();
}
function wasExpired(): boolean {
  try {
    return localStorage.getItem(EXPIRED_KEY) === "1";
  } catch {
    return expired;
  }
}
const dead = localDeadStore(typeof localStorage === "undefined" ? null : localStorage);
let dropping = false;
function onDead(c: SupabaseClient) {
  if (!expired) {
    console.warn("[remote] session refusée par le serveur : déconnexion, à refaire");
    setExpired(true);
  }
  if (dropping) return;
  dropping = true;
  setTimeout(() => {
    void c.auth
      .signOut({ scope: "local" })
      .catch(() => {})
      .finally(() => {
        dropping = false;
        // Les autres fenêtres oublient aussi leur copie.
        if (isService) void say("session://is", null);
      });
  }, 0);
}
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
      global: { fetch: guardFetch(fetch.bind(globalThis), dead, () => onDead(mine)) },
      auth: {
        // Seul le service garde la session et la renouvelle (voir `relay`,
        // plus haut) ; une fenêtre n'en tient qu'une copie, en mémoire.
        persistSession: isService,
        autoRefreshToken: isService,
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
    if (event === "SIGNED_IN" && session && expired) setExpired(false);
    // Une fenêtre qui s'ouvre n'a encore rien : « pas connecté » ne devient
    // vrai qu'une fois le service entendu (`relay`), sans quoi le bouton
    // « Se connecter » clignoterait à chaque ouverture.
    if (isService || heard || event !== "INITIAL_SESSION") ready = true;
    emit();
    // Se connecter annonce le poste tout de suite, sans attendre le battement.
    // Hors du rappel : Supabase y tient un verrou que nos requêtes attendraient.
    if (event === "SIGNED_IN") setTimeout(() => void sync(), 0);
    // La session, dite à l'autre côté (`relay`).
    const t = tokensOf(session);
    if (isService) {
      if (event !== "INITIAL_SESSION" || t) void say("session://is", t);
    } else if (t && t.refresh_token !== adopted && (event === "SIGNED_IN" || event === "TOKEN_REFRESHED")) {
      // Tapée ici, ou renouvelée ici faute de mieux : le service l'adopte.
      adopted = t.refresh_token;
      void say("session://set", t);
    }
  });
  relay();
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
  // Une fenêtre ne publie rien elle-même : elle le demande au service, une
  // fois ses réglages écrits — c'est sur le disque qu'il les relira.
  if (!isService) {
    await prefs.settled();
    await say("remote://sync");
    return;
  }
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

  // Ce que le poste a à dire, lu ici : si rien n'a changé depuis la dernière
  // publication complète, le battement s'arrête à la présence.
  const lists = new Map<string, LocalConversation[]>();
  let listed = true;
  for (const r of rows) {
    const list = await invoke<LocalConversation[]>("conversations_list", { projectId: r.local_id }).catch(() => {
      listed = false;
      return [] as LocalConversation[];
    });
    // Les archives aussi : rangées, elles restent lisibles et cherchables de
    // loin, marquées comme telles.
    const archived = await invoke<LocalConversation[]>("conversations_archived", { projectId: r.local_id }).catch(
      () => [] as LocalConversation[]
    );
    lists.set(r.local_id, [...list, ...archived].filter((x) => !x.pending && SHOWN.has(x.kind)));
  }
  const said = sameSay.key(
    // Le serveur aussi : en changer, c'est une base qui n'a rien entendu.
    `${p[URL_KEY] ?? ""} ${owner}`,
    id,
    rows.map((r) => ({
      id: r.local_id,
      name: r.name,
      conversations: (lists.get(r.local_id) ?? []).map((x) => ({
        id: x.id,
        title: x.title,
        kind: x.kind,
        archived: x.archivedAt ?? "",
      })),
    }))
  );
  const light = listed && sameSay.same(said, Date.now());

  let clean = listed;
  // Les lignes des projets de ce poste, telles que la base les a après cette
  // synchronisation. `null` en allégé : celles de la dernière complète.
  let projectList: { id: string; local_id: string }[] | null = null;
  if (!light) {
    // On lit d'abord, on n'écrit que la différence (`lib/syncDiff.ts`) : un
    // upsert réécrit même une ligne identique, et réveille chaque téléphone.
    const had = await c.from("projects").select("id,local_id,name").eq("machine_id", id);
    if (had.error) {
      console.warn("[remote] projects", had.error.message);
      sameSay.forget();
      return;
    }
    const plan = planProjects(
      id,
      rows.map((r) => ({ local_id: r.local_id, name: r.name })),
      (had.data ?? []) as HadProject[],
      new Date().toISOString()
    );
    projectList = [...plan.kept].map(([local_id, row]) => ({ id: row, local_id }));
    if (plan.write.length) {
      const up = await c
        .from("projects")
        .upsert(plan.write, { onConflict: "machine_id,local_id" })
        .select("id,local_id");
      if (up.error) {
        clean = false;
        console.warn("[remote] projects", up.error.message);
      }
      for (const r of (up.data ?? []) as { id: string; local_id: string }[]) projectList.push(r);
    }

    // Ce qui n'est plus activé part de la base, et la cascade emporte le reste.
    if (plan.gone.length) {
      const del = await c.from("projects").delete().in("id", plan.gone);
      if (del.error) {
        clean = false;
        console.warn("[remote] projects", del.error.message);
      }
    }
  }

  const ok = await syncConversations(c, projectList, lists);
  // Seule une publication complète et sans erreur vaut « déjà dit » : après
  // un échec, la minute suivante réessaie tout.
  if (!light) {
    if (clean && ok) sameSay.told(said, Date.now());
    else sameSay.forget();
  }
}

/**
 * Ce que la dernière publication complète a dit — pour ne pas le redire
 * chaque minute. Six à huit requêtes par battement, par poste, jour et nuit,
 * pour réécrire les mêmes lignes : c'était l'essentiel du trafic d'un poste
 * au repos. Une complète repasse quand même toutes les dix minutes, pour ce
 * que la base aurait perdu sans que le poste le sache.
 */
const sameSay = new SameSay(10 * 60_000);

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
  /** Rangée dans les archives (`conversations.rs`) : quand, en RFC 3339. */
  archivedAt?: string;
}

/** Les conversations rangées de ce poste, par leur identifiant local : un
 *  message pour l'une d'elles la ressort d'abord (`bridge.ts`). */
export const archivedLocal = new Set<string>();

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
/** Les colonnes que la base connaît, apprises à la première lecture : sans
 *  `extras.sql` ou `archive.sql`, `kind` ou `archived_at` manquent. */
let conversationCols: Columns | null = null;

/** Ce que la base a des conversations d'un projet. `null` : illisible. */
async function readConversations(
  c: SupabaseClient,
  project: string
): Promise<{ rows: HadConversation[]; cols: Columns } | null> {
  const tries: Columns[] = conversationCols
    ? [conversationCols]
    : [
        { kind: true, archived: true },
        { kind: true, archived: false },
        { kind: false, archived: false },
      ];
  for (const cols of tries) {
    const fields = ["id", "local_id", "title", ...(cols.kind ? ["kind"] : []), ...(cols.archived ? ["archived_at"] : [])];
    const r = await c.from("conversations").select(fields.join(",")).eq("project_id", project);
    if (!r.error) {
      conversationCols = cols;
      return { rows: (r.data ?? []) as unknown as HadConversation[], cols };
    }
    // 42703 : colonne inconnue — on essaie sans. Toute autre erreur s'arrête là.
    if (r.error.code !== "42703") {
      console.warn("[remote] conversations", r.error.message);
      return null;
    }
  }
  return null;
}

async function syncConversations(
  c: SupabaseClient,
  projectList: { id: string; local_id: string }[] | null,
  lists: Map<string, LocalConversation[]>
): Promise<boolean> {
  // Allégé : les lignes sont celles de la dernière publication complète.
  const light = projectList === null;
  const projects = projectList ?? [...projectRows].map(([id, local_id]) => ({ id, local_id }));

  let ok = true;
  const next = new Map<string, Link>();
  if (light) links.forEach((v, k) => next.set(k, v));
  projectRows.clear();
  for (const p of projects) projectRows.set(p.id, p.local_id);
  for (const p of projects) {
    const shown = lists.get(p.local_id) ?? [];

    if (!light) {
      // Ce que la base a pour ce projet, puis seulement la différence : une
      // conversation neuve, renommée, archivée ou désarchivée, ou perdue par
      // la base. Plus rien n'est réécrit à l'identique (`lib/syncDiff.ts`).
      const had = await readConversations(c, p.id);
      if (!had) {
        ok = false;
        continue;
      }
      const kindOf = new Map(shown.map((x) => [x.id, x.kind]));
      const plan = planConversations(
        p.id,
        shown.map((x) => ({ local_id: x.id, title: x.title, kind: x.kind, archived_at: x.archivedAt ?? "" })),
        had.rows,
        had.cols
      );
      for (const [local, row] of plan.kept) next.set(local, { project: p.local_id, row, kind: kindOf.get(local) ?? "" });
      if (plan.write.length) {
        const up = await c
          .from("conversations")
          .upsert(plan.write, { onConflict: "project_id,local_id" })
          .select("id,local_id");
        if (up.error) {
          ok = false;
          console.warn("[remote] conversations", up.error.message);
        }
        for (const r of (up.data ?? []) as { id: string; local_id: string }[])
          next.set(r.local_id, { project: p.local_id, row: r.id, kind: kindOf.get(r.local_id) ?? "" });
      }
      if (plan.gone.length) {
        const del = await c.from("conversations").delete().in("id", plan.gone);
        if (del.error) {
          ok = false;
          console.warn("[remote] conversations", del.error.message);
        }
      }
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
  }

  if (!light) {
    archivedLocal.clear();
    for (const list of lists.values()) for (const x of list) if (x.archivedAt) archivedLocal.add(x.id);
  }
  const added = [...next.keys()].filter((k) => !links.has(k));
  links.clear();
  next.forEach((v, k) => links.set(k, v));
  if (added.length) linkedListeners.forEach((l) => l(added));
  return ok;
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
    // Le service ferme la session pour de bon ; cette fenêtre oublie sa copie.
    if (isService) await get()?.auth.signOut({ scope: "local" });
    else {
      await say("session://out");
      await get()?.auth.signOut({ scope: "local" });
    }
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
  /** Déconnecté parce que le serveur a refusé la session : à redire. */
  expired: boolean;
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
  const x = useSyncExternalStore(watch, () => expired);
  // Relu sur le stockage aussi : au redémarrage, c'est lui qui s'en souvient.
  return { ready: r, email: e, expired: !e && (x || wasExpired()) };
}
