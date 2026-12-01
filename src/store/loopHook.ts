import { useMemo } from "react";
import { prefs, usePrefs } from "./prefs";
import { MACHINE_ID, remote } from "./remote";

/**
 * **Le lien d'une boucle**, côté poste.
 *
 * Un par conversation, qui survit aux redémarrages : on le colle une fois dans
 * une CI. La base n'en garde que l'empreinte (`supabase/loop.sql`) ; le jeton
 * lui-même reste ici, dans les préférences du poste, pour qu'on puisse le
 * recopier depuis la bande de la boucle.
 *
 * Le poste publie l'état de la boucle (`off`, `idle`, `busy`) : c'est ce que
 * la fonction lit pour accepter ou refuser un appel, et ce qu'elle répond.
 */
const HOOKS = "loopHooks";

export interface Hook {
  /** La ligne dans `loop_hooks`. */
  id: string;
  secret: string;
}

type Hooks = Record<string, Hook>;

function read(): Hooks {
  try {
    return JSON.parse(prefs.get(HOOKS) || "{}") as Hooks;
  } catch {
    return {};
  }
}

function save(next: Hooks) {
  prefs.write(HOOKS, Object.keys(next).length ? JSON.stringify(next) : "");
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

export type HookState = "off" | "idle" | "busy";

export const loopHook = {
  url: (h: Hook) => `${remote.url()}/functions/v1/loop?t=${h.secret}`,

  /** Pas de compte, pas de lien : la fonction ne saurait pas à qui il est. */
  possible: () => !!remote.client() && !!prefs.get(MACHINE_ID),

  async create(convId: string): Promise<Hook> {
    const c = remote.client();
    const m = prefs.get(MACHINE_ID);
    if (!c || !m) throw new Error("not signed in");
    const secret = token();
    // Une ligne restée d'un lien d'avant (préférences perdues) : on la remplace.
    await c.from("loop_hooks").delete().eq("machine_id", m).eq("conversation", convId);
    const r = await c
      .from("loop_hooks")
      .insert({ machine_id: m, conversation: convId, token_hash: await sha256(secret) })
      .select("id")
      .single();
    if (r.error) throw new Error(r.error.message);
    const h = { id: (r.data as { id: string }).id, secret };
    save({ ...read(), [convId]: h });
    return h;
  },

  async revoke(convId: string) {
    const h = read()[convId];
    if (!h) return;
    const next = read();
    delete next[convId];
    save(next);
    const r = await remote.client()?.from("loop_hooks").delete().eq("id", h.id);
    if (r?.error) throw new Error(r.error.message);
  },

  async publish(h: Hook, state: HookState) {
    const r = await remote.client()?.from("loop_hooks").update({ state }).eq("id", h.id);
    if (r?.error) console.warn("[loop] state", r.error.message);
  },

  /**
   * Écoute les appels du lien. `onFire` est appelé pour chacun, et l'appel est
   * acquitté (`pending` repasse à faux). Un appel arrivé pendant qu'on
   * n'écoutait pas est acquitté sans rien lancer : la fonction l'avait accepté
   * sur un état qui ne vaut plus.
   */
  listen(h: Hook, onFire: () => void): () => void {
    const c = remote.client();
    if (!c) return () => {};
    const ack = () => void c.from("loop_hooks").update({ pending: false }).eq("id", h.id);
    void c
      .from("loop_hooks")
      .select("pending")
      .eq("id", h.id)
      .maybeSingle()
      .then((r) => {
        if (r.data?.pending) ack();
      });
    const channel = c
      .channel(`loop:${h.id}:${crypto.randomUUID()}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "loop_hooks", filter: `id=eq.${h.id}` },
        (e) => {
          if (!(e.new as { pending?: boolean }).pending) return;
          onFire();
          ack();
        }
      )
      .subscribe();
    return () => void channel.unsubscribe();
  },
};

export function useLoopHook(convId: string): Hook | null {
  const raw = usePrefs()[HOOKS] ?? "";
  const h = useMemo(() => read()[convId] ?? null, [raw, convId]);
  // Le même objet tant que le lien ne change pas : il sert de dépendance.
  return useMemo(() => h, [h?.id, h?.secret]);
}
