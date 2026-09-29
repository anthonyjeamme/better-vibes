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
}

export type ConvState = "running" | "ready" | "waiting";

export interface Conversation {
  id: string;
  project_id: string;
  /** Son identifiant sur le poste. */
  local_id: string;
  title: string;
  state: ConvState;
  last_reply: string | null;
  /** Pendant un tour, les derniers outils de l'agent. */
  activity: Step[] | null;
  updated_at: string;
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
  steering?: boolean;
}

export interface AskOption {
  id: string;
  label: string;
  /** Le genre ACP : `allow_once`, `allow_always`, `reject_once`… */
  kind: string;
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
  payload: { text?: string; images?: string[]; fresh?: boolean; id?: string };
  status: "pending" | "done" | "failed";
  result: { error?: string } | null;
}
