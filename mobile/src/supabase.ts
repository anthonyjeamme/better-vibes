import { createClient } from "@supabase/supabase-js";
import { guardFetch, localDeadStore } from "./deadSession";

/**
 * Le serveur Better Vibes — le même que celui du poste (`src/store/remote.ts`).
 *
 * La clé est publique par nature : ce qui protège, ce sont les règles RLS de
 * `supabase/schema.sql`. Chacun ne lit que ses propres lignes.
 */
const URL = "https://slznvxjozohgifivctmm.supabase.co";
const KEY = "sb_publishable_qA_W5J8dPn5p4NNJsCrvrw_Iat2dVub";

/** Pour essayer contre un Supabase local : `VITE_SUPABASE_URL` et
 *  `VITE_SUPABASE_KEY` prennent le pas. Sans eux, le vrai serveur. */
const env = import.meta.env as Record<string, string | undefined>;

/**
 * Une session que le serveur refuse pour de bon (déconnectée ailleurs,
 * révoquée, jeton déjà utilisé) ne se redemande plus en boucle
 * (`deadSession.ts`) : on se déconnecte ici, et l'écran de connexion dit
 * pourquoi.
 */
const EXPIRED_KEY = "better-vibes.session-expired";
const dead = localDeadStore(typeof localStorage === "undefined" ? null : localStorage);
let dropping = false;

export function sessionExpired(): boolean {
  try {
    return localStorage.getItem(EXPIRED_KEY) === "1";
  } catch {
    return false;
  }
}

function onDead() {
  try {
    localStorage.setItem(EXPIRED_KEY, "1");
  } catch {
    /* rien à retenir */
  }
  if (dropping) return;
  dropping = true;
  setTimeout(() => {
    void supabase.auth
      .signOut({ scope: "local" })
      .catch(() => {})
      .finally(() => {
        dropping = false;
      });
  }, 0);
}

export const supabase = createClient(env.VITE_SUPABASE_URL || URL, env.VITE_SUPABASE_KEY || KEY, {
  global: { fetch: guardFetch(fetch.bind(globalThis), dead, onDead) },
  auth: { persistSession: true, autoRefreshToken: true },
});

supabase.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_IN" && session) {
    try {
      localStorage.removeItem(EXPIRED_KEY);
    } catch {
      /* rien à effacer */
    }
  }
});

export interface Machine {
  id: string;
  name: string;
  last_seen: string;
  /** Le compte qui fait tourner la machine : le mien, celui d'un autre, ou le
   *  compte technique d'une machine d'organisation. */
  user_id?: string;
  /** L'organisation à qui elle appartient ; rien pour un PC personnel. */
  org_id?: string | null;
  /** L'adresse de sa porte, quand son tunnel est relié (`direct.ts`). */
  tunnel_host?: string | null;
}

/**
 * Ce que j'ai le droit de faire dans un projet (`supabase/access.sql`) :
 * 1 lire · 2 écrire · 3 décider · 4 c'est ma machine. Les commandes sont un
 * droit à part, et `manage` dit si c'est moi qui l'ouvre aux organisations.
 */
export interface Right {
  project_id: string;
  level: number;
  commands: boolean;
  manage: boolean;
}

export interface Org {
  id: string;
  name: string;
}

export type Role = "owner" | "admin" | "member";

export interface OrgMember {
  org_id: string;
  email: string;
  /** Vide tant que la personne ne s'est pas connectée avec cette adresse. */
  user_id: string | null;
  role: Role;
}

export interface Profile {
  id: string;
  email: string;
  name: string;
}

/** Le compte technique d'une machine d'organisation. */
export interface MachineAccount {
  user_id: string;
  org_id: string;
  name: string;
  created_at: string;
  revoked_at: string | null;
}

/** Un projet ouvert à une organisation : le plafond de ce qu'elle distribue. */
export interface ProjectShare {
  project_id: string;
  org_id: string;
  max_level: number;
  allow_commands: boolean;
}

/** Le droit donné à un membre, sous ce plafond. */
export interface ProjectAccess {
  project_id: string;
  org_id: string;
  user_id: string;
  level: number;
  commands: boolean;
}

export interface RemoteProject {
  id: string;
  machine_id: string;
  local_id: string;
  name: string;
  /** La fenêtre du projet est ouverte sur le poste : ses enchaînements tournent. */
  live: boolean;
}

export type ConvState = "running" | "ready" | "waiting";

export interface Conversation {
  id: string;
  project_id: string;
  /** Son identifiant sur le poste. */
  local_id: string;
  /** `""` un fil d'agent, `chain` un enchaînement, `doc` un document. */
  kind: string;
  title: string;
  state: ConvState;
  last_reply: string | null;
  /** Pendant un tour, les derniers outils de l'agent. */
  activity: Step[] | null;
  /** Le modèle et l'effort : ce que l'agent propose, ce qui est en place.
   *  Absent tant que le fil n'a pas été ouvert sur le poste. */
  config?: Knob[] | null;
  /** Rangée sur le poste : quand. Absent ou vide : dans la liste. */
  archived_at?: string | null;
  updated_at: string;
}

export interface Knob {
  id: "model" | "effort";
  name: string;
  currentValue?: string;
  options: { value: string; name: string }[];
}

export interface Step {
  title: string;
  done: boolean;
}

/** Un message du fil : l'humain ou l'agent, sans les outils. */
export interface Item {
  k: "user" | "agent";
  t: string;
  phone?: boolean;
  /** Déposé par l'assistant vocal (le connecteur), qui reformule. */
  voice?: boolean;
  steering?: boolean;
  /** Qui l'a écrit, quand ce n'est pas celui qui tient la machine. */
  by?: string;
  /** Les images que l'agent nomme : le chemin écrit, et sa copie dans le seau
   *  `attachments` — absente quand le fichier n'existe pas sur le poste. */
  img?: { p: string; s?: string; far?: true }[];
}

export interface AskOption {
  id: string;
  label: string;
  /** Le genre ACP : `allow_once`, `allow_always`, `reject_once`… — ou une
   *  question de nos outils : `ask`, `plan`, `push` (`store/bridge.ts`). */
  kind: string;
  hint?: string;
  /** `kind: "plan"` : le plan proposé. */
  plan?: Plan;
  /** `kind: "push"` : ce que la publication livre. */
  push?: { why: string };
}

export interface Plan {
  steps: string[];
  skip: string[];
  choices: { question: string; options: string[] }[];
}

export interface Ask {
  id: string;
  conversation_id: string;
  question: string;
  options: AskOption[];
  answer: string | null;
}

/** Un message envoyé d'ici. Le poste l'efface une fois transmis : ce qui reste
 *  attend encore, ou a échoué. */
export interface Request {
  id: string;
  conversation_id: string | null;
  project_id?: string;
  kind?: string;
  payload: {
    text?: string;
    images?: string[];
    fresh?: boolean;
    id?: string;
    action?: string;
    conversation?: string;
    config?: Record<string, string>;
  };
  status: "pending" | "done" | "failed";
  result: { error?: string } | null;
}

export type TaskState =
  | "bloquee"
  | "cadrage"
  | "a_valider"
  | "en_cours"
  | "en_attente"
  | "interrompue"
  | "echouee"
  | "terminee"
  | "annulee";

/** Une tâche d'un enchaînement, telle que le poste la publie. */
export interface ChainTask {
  id: string;
  title: string;
  state: TaskState;
  created: string;
  started: string;
  updated: string;
  result: string;
  /** Un agent la lit pour la cadrer. */
  framing: boolean;
}

export interface ChainView {
  /** La file enchaîne-t-elle ? Un échec l'arrête. */
  queue: boolean;
  tasks: ChainTask[];
}
