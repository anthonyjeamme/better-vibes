import { rewrite } from "../lib/chantier";
import { attach, change, chantierOf, entriesOf, lastWords, look, openSub } from "./chantier";

/**
 * Les outils du chef de chantier (`chantier_*`, côté `mcp.rs`). Il n'agit que
 * sur son chantier : c'est sa conversation qui dit lequel, jamais lui.
 */
export interface ChiefAct {
  action: string;
  conversation?: string;
  title?: string;
  brief?: string;
  task?: string;
  goal?: unknown;
  state?: unknown;
  decisions?: unknown;
}

/** Ce qu'on rend du dernier message d'une sous-tâche. */
const REPORT = 6_000;

export async function chiefAct(
  projectId: string,
  a: ChiefAct,
  readProcess: (task: string) => Promise<string>
): Promise<string> {
  const c = await chantierOf(projectId, a.conversation ?? "");

  if (a.action === "chantier-open") {
    const sub = await openSub(projectId, c, (a.title ?? "").trim().slice(0, 60), (a.brief ?? "").trim());
    return `Ouverte : « ${sub.title} » [${sub.id}]. Elle travaille de son côté ; ne l'attends pas.`;
  }

  if (a.action === "chantier-read") {
    const sub = c.subs.find((s) => s.id === a.task);
    if (!sub) throw new Error(`Pas de sous-tâche « ${a.task ?? ""} » dans ce chantier.`);
    if (sub.kind === "process") return readProcess(sub.id);
    const { state } = (await look(projectId, [sub]))[sub.id];
    const { text, error } = lastWords(await entriesOf(projectId, sub.id));
    const word = {
      needs: "elle attend une réponse de l'humain, dans sa conversation",
      failed: "en échec",
      working: "au travail",
      ready: "elle a rendu son tour",
      done: "terminée",
    }[state];
    return [
      `« ${sub.title} » : ${word}.`,
      error && `Erreur : ${error}`,
      text ? `Son dernier message :\n${text.length > REPORT ? `…${text.slice(-REPORT)}` : text}` : "Elle n'a encore rien dit.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (a.action === "chantier-update") {
    await change(projectId, c.id, (now) => ({ ...now, sheet: rewrite(now.sheet, a) }));
    return "Fiche réécrite.";
  }

  throw new Error("geste inconnu");
}

/** Un process lancé par le chef rejoint son chantier. */
export const attachRun = async (projectId: string, conversation: string, run: { id: string; title: string }) =>
  attach(projectId, (await chantierOf(projectId, conversation)).id, { kind: "process", id: run.id, title: run.title });
