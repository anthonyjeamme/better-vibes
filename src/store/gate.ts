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
 *   les clés des appareils qui ont accès aux projets de ce poste, avec leurs
 *   droits (`machine_trust`, `supabase/devices.sql`), et on les lui donne. Une
 *   clé révoquée, un droit retiré : la porte l'apprend à la relecture
 *   suivante. Si la base ne répond pas, la porte garde la dernière liste.
 * - **exécuter ce qu'elle a admis.** Une demande vérifiée arrive par
 *   `gate://request`, sous la forme d'une ligne de `requests` ; on la passe au
 *   même code que celles de la base (`handle`, `bridge.ts`), et on rend son
 *   issue à la porte (`gate_reply`).
 */

/** La révocation d'une clé met au plus ce délai à atteindre la porte. */
const TRUST_EVERY_MS = 60_000;

interface TrustRow {
  device_id: string;
  user_id: string;
  user_name: string;
  public_key: string;
  project_id: string;
  level: number;
  commands: boolean;
}

let warned = false;
async function refreshTrust() {
  const c = remote.client();
  const machine = prefs.get(MACHINE_ID);
  if (!c || !machine) return;
  const session = (await c.auth.getSession()).data.session;
  if (!session) return;
  const r = await c.rpc("machine_trust", { m: machine });
  if (r.error) {
    // Une base sans `devices.sql` : la porte n'admet personne, et on ne le
    // répète pas chaque minute.
    if (!warned) console.warn("[porte] liste des clés illisible :", r.error.message);
    warned = true;
    return;
  }
  warned = false;
  const entries = ((r.data ?? []) as TrustRow[]).map((x) => ({
    device: x.device_id,
    user: x.user_id,
    name: x.user_name,
    key: x.public_key,
    project: x.project_id,
    level: x.level,
    commands: x.commands,
  }));
  await invoke("gate_trust_set", {
    trust: { machine, account: session.user.id, entries },
  }).catch((e) => console.warn("[porte] liste non transmise", e));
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
