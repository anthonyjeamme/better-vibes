import { invoke } from "@tauri-apps/api/core";
import { translate } from "../i18n";
import type { Need, NeedState } from "../lib/embed";
import type { Run } from "../lib/process";
import { placeOf, readText, serveRun } from "./process";

/**
 * Les serveurs dont dépend une page posée dans un fil : leur état, et les lancer.
 * Deux appelants : le fil (`components/Embed`) et le pont, pour le téléphone,
 * qui ne fait que regarder (`bridge.ts`).
 */

/** Une tâche de process se lit sur le disque : elle peut être finie, ou menée ailleurs. */
async function runOf(projectId: string, id: string): Promise<Run | null> {
  if (/[\\/]|^\.+$/.test(id)) return null;
  const raw = await readText(projectId, `${(await placeOf(projectId)).runs}/${id}/state.json`);
  return raw ? (JSON.parse(raw) as Run) : null;
}

export async function stateOf(projectId: string, needs: Need[], lan = false): Promise<NeedState[]> {
  const gone = new Set<number>();
  const asked = await Promise.all(
    needs.map(async (n, i) => {
      if (!n.process) return n;
      const tree = (await runOf(projectId, n.process).catch(() => null))?.worktree;
      if (!tree?.port) gone.add(i);
      return { name: n.name ?? n.process, run: tree?.server ?? "", port: tree?.port };
    })
  );
  const states = await invoke<NeedState[]>("embed_state", { projectId, needs: asked, lan });
  return states.map((s, i) => (gone.has(i) ? { ...s, state: "missing" } : s));
}

/** Sait-on le lancer ? Un port seul ne dit pas ce qui l'occupe d'habitude. */
export const canStart = (n: Need) => !!(n.service || n.process || n.command);

type Start = { outcome: "started" | "alreadyRunning" } | { outcome: "blocked"; byName: string };

/** Lance une dépendance arrêtée, par la même porte que le reste de l'app. */
export async function startNeed(projectId: string, n: Need): Promise<void> {
  if (n.service) {
    const all = await invoke<{ id: string }[]>("services_read", { projectId });
    const service = all.find((s) => s.id === n.service);
    if (!service) throw new Error(translate("embed.missing", { name: n.service }));
    const out = await invoke<Start>("service_start", { projectId, service });
    if (out.outcome === "blocked") throw new Error(translate("embed.blocked", { name: out.byName }));
  } else if (n.process) {
    await serveRun(projectId, n.process);
  } else if (n.command) {
    await invoke("run_start", {
      projectId,
      name: n.name ?? "",
      command: n.command,
      dir: n.dir ?? "",
      wait: false,
    });
  }
}
