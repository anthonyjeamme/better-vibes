import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { prefs } from "./prefs";
import { MACHINE_ID, remote } from "./remote";

/**
 * **La porte du poste, côté pont** (`src-tauri/src/gate.rs`).
 *
 * Deux choses, et seulement dans la fenêtre qui porte le pont :
 *
 * - **dire à la porte qui reconnaître.** Chaque minute, on relit dans la base
 *   qui a accès aux projets de ce poste et à quel niveau (`machine_rights`),
 *   et les clés à reconnaître (`machine_keys`, `supabase/devices.sql`), et on
 *   les lui donne. Une
 *   clé révoquée, un droit retiré : la porte l'apprend à la relecture
 *   suivante. Si la base ne répond pas, la porte garde la dernière liste.
 * - **exécuter ce qu'elle a admis.** Une demande vérifiée arrive par
 *   `gate://request`, sous la forme d'une ligne de `requests` ; on la passe au
 *   même code que celles de la base (`handle`, `bridge.ts`), et on rend son
 *   issue à la porte (`gate_reply`).
 */

/** La révocation d'une clé met au plus ce délai à atteindre la porte. */
const TRUST_EVERY_MS = 60_000;

interface RightRow {
  user_id: string;
  user_name: string;
  project_id: string;
  level: number;
  commands: boolean;
}
interface KeyRow {
  device_id: string;
  user_id: string | null;
  public_key: string;
}

let warned = false;
async function refreshTrust() {
  const c = remote.client();
  const machine = prefs.get(MACHINE_ID);
  if (!c || !machine) return;
  const session = (await c.auth.getSession()).data.session;
  if (!session) return;
  const [rights, keys] = await Promise.all([
    c.rpc("machine_rights", { m: machine }),
    c.rpc("machine_keys", { m: machine }),
  ]);
  const error = rights.error ?? keys.error;
  if (error) {
    // Une base sans `devices.sql` : la porte n'admet personne, et on ne le
    // répète pas chaque minute.
    if (!warned) console.warn("[porte] liste des clés illisible :", error.message);
    warned = true;
    return;
  }
  warned = false;
  await invoke("gate_trust_set", {
    trust: {
      machine,
      account: session.user.id,
      rights: ((rights.data ?? []) as RightRow[]).map((x) => ({
        user: x.user_id,
        name: x.user_name,
        project: x.project_id,
        level: x.level,
        commands: x.commands,
      })),
      keys: ((keys.data ?? []) as KeyRow[]).map((x) => ({
        device: x.device_id,
        user: x.user_id,
        key: x.public_key,
      })),
    },
  }).catch((e) => console.warn("[porte] liste non transmise", e));
}

/**
 * **Le tunnel** (`src-tauri/src/tunnel.rs`) : la porte joignable de dehors.
 *
 * Réglage `tunnelMode` : vide, le tunnel nommé de ce poste, que la fonction
 * `tunnel` crée la première fois et rend ensuite ; `quick`, un tunnel
 * éphémère de Cloudflare, pour les essais ; `off`, pas de tunnel.
 *
 * Une fois relié, on publie son adresse sur la ligne du poste
 * (`machines.tunnel_host`) : c'est là que le téléphone et le connecteur vocal
 * la lisent. Tombé, on l'efface — et ils repassent par la base.
 */
export const TUNNEL_MODE = "tunnelMode";
const TUNNEL_EVERY_MS = 30_000;
let tunnelWarned = "";
let published: string | null | undefined;
/** Un refus de la fonction (pas configurée, compte révoqué) : on ne la
 *  redemande pas toutes les demi-minutes. */
const RETRY_NAMED_MS = 10 * 60_000;
let namedFailedAt = 0;

interface TunnelStatus {
  mode: string;
  host: string;
  connected: boolean;
  error: string;
}

async function publish(host: string | null) {
  const c = remote.client();
  const machine = prefs.get(MACHINE_ID);
  if (!c || !machine || published === host) return;
  const r = await c.from("machines").update({ tunnel_host: host }).eq("id", machine);
  // Une base sans `tunnels.sql` : la colonne n'existe pas, rien à publier.
  if (!r.error) published = host;
}

async function tunnel() {
  const c = remote.client();
  const machine = prefs.get(MACHINE_ID);
  const mode = prefs.get(TUNNEL_MODE);
  const session = c ? (await c.auth.getSession()).data.session : null;
  if (!c || !machine || !session || mode === "off") {
    await invoke("tunnel_stop").catch(() => {});
    if (c && machine && session) await publish(null);
    return;
  }
  const status = await invoke<TunnelStatus>("tunnel_status").catch(() => null);
  if (!status?.mode || status.mode !== (mode === "quick" ? "quick" : "named")) {
    try {
      if (mode === "quick") {
        await invoke("tunnel_start", {});
      } else {
        if (Date.now() - namedFailedAt < RETRY_NAMED_MS) return;
        const r = await c.functions.invoke<{ token?: string; host?: string }>("tunnel", { body: { machine } });
        if (r.error || !r.data?.token || !r.data.host) {
          const why = String(r.error?.message ?? "réponse vide");
          if (tunnelWarned !== why) console.warn("[tunnel] pas de tunnel nommé :", why);
          tunnelWarned = why;
          namedFailedAt = Date.now();
          return;
        }
        await invoke("tunnel_start", { token: r.data.token, host: r.data.host });
      }
    } catch (e) {
      const why = String(e);
      if (tunnelWarned !== why) console.warn("[tunnel]", why);
      tunnelWarned = why;
      return;
    }
  }
  const now = await invoke<TunnelStatus>("tunnel_status").catch(() => null);
  await publish(now?.connected && now.host ? now.host : null);
}

interface Arrival {
  id: string;
  request: { id: string } & Record<string, unknown>;
}

/**
 * Branche la porte sur le pont. `handle` est celui du pont ; `direct` la
 * table où il cherche à qui répondre pour une demande sans ligne.
 */
export function startGate<R extends { id: string }>(
  handle: (r: R) => Promise<unknown>,
  direct: Map<string, (ok: boolean, result: unknown) => void>
) {
  void refreshTrust();
  setInterval(() => void refreshTrust(), TRUST_EVERY_MS);
  // Le tunnel après la liste : une porte joignable doit déjà savoir qui
  // reconnaître. Puis on suit son état, pour publier ou effacer l'adresse.
  setTimeout(() => void tunnel(), 5_000);
  setInterval(() => void tunnel(), TUNNEL_EVERY_MS);

  void listen<Arrival>("gate://request", async (e) => {
    const { id, request } = e.payload;
    const reply = (ok: boolean, result: unknown) =>
      void invoke("gate_reply", { id, ok, result }).catch(() => {});
    direct.set(request.id, reply);
    try {
      await handle(request as unknown as R);
    } catch (err) {
      direct.get(request.id)?.(false, String(err));
    }
    // Rien n'a répondu : la demande ne menait nulle part sur ce poste. On le
    // dit plutôt que de laisser la porte attendre.
    if (direct.has(request.id)) {
      direct.delete(request.id);
      reply(false, "demande non traitée par ce poste");
    }
  });
}
