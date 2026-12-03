import { createClient } from "@supabase/supabase-js";

/**
 * Le serveur Better Vibes — le même que celui du poste (`src/store/remote.ts`).
 *
 * La clé est publique par nature : ce qui protège, ce sont les règles RLS de
 * `supabase/schema.sql`. Chacun ne lit que ses propres lignes.
 */
const URL = "https://slznvxjozohgifivctmm.supabase.co";
const KEY = "sb_publishable_qA_W5J8dPn5p4NNJsCrvrw_Iat2dVub";

export const supabase = createClient(URL, KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

export interface Machine {
  id: string;
  name: string;
  last_seen: string;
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
