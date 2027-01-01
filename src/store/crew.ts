import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { streamOf } from "./agentStream";
import { deliver } from "./process";
import { remote } from "./remote";

/**
 * **Les conversations d'un agent autonome**, vues de la page qui les ouvre.
 *
 * Tout se décide côté Rust (`crew.rs`) : quand partir, avec quels outils, quand
 * relancer. Ici, les trois gestes qui demandent une page : ouvrir le fil et lui
 * dire son premier message, lui en dire un autre, le montrer ou le ranger. La
 * fenêtre de service les fait, jamais une fenêtre qu'on peut fermer.
 */
export interface CrewAct {
  action: "crew-open" | "crew-say" | "crew-show" | "crew-file";
  conversation: string;
  title: string;
  model?: string;
  text: string;
  /** À l'ouverture : ce que l'humain lit à la place de `text`. */
  said?: string;
  /** Le nom de l'agent, affiché avec ce qu'on lui dit. */
  by?: string;
}

export const isCrewAct = (a: { action: string }): a is CrewAct => a.action.startsWith("crew-");

/** L'onglet, ici et au téléphone. Sans effet s'il existe déjà. */
async function show(projectId: string, a: CrewAct) {
  await invoke("conversation_create", {
    projectId,
    id: a.conversation,
    title: a.title,
    after: null,
    pane: null,
    pending: false,
  });
  await emit("conversations://changed", { projectId });
  await remote.sync().catch((e) => console.warn("[crew] sync", e));
}

/** Finie : aux archives, où elle reste lisible. Déjà fermée par l'humain : rien. */
async function file(projectId: string, { conversation: id }: CrewAct) {
  const open = await invoke<{ id: string }[]>("conversations_list", { projectId });
  if (!open.some((c) => c.id === id)) return;
  await streamOf(id).stop();
  await invoke("conversation_archive", { projectId, id });
  await emit("conversations://changed", { projectId });
  await remote.sync().catch((e) => console.warn("[crew] sync", e));
}

export async function crewAct(projectId: string, a: CrewAct): Promise<void> {
  if (a.action === "crew-show") return show(projectId, a);
  if (a.action === "crew-file") return file(projectId, a);
  if (a.action === "crew-say") {
    await show(projectId, a);
    return deliver(projectId, a.conversation, a.text, a.by ?? "");
  }
  const stream = streamOf(a.conversation);
  try {
    // Le modèle avant l'onglet, comme pour une étape de process : dès que
    // l'onglet existe, une fenêtre ouverte peut démarrer l'agent.
    if (a.model) {
      await invoke("agent_set_config", {
        projectId,
        conversation: a.conversation,
        configId: "model",
        value: a.model,
      });
    }
    await stream.start(projectId);
  } finally {
    // Même raté : l'humain voit le fil, et ce qu'il dit.
    await show(projectId, a);
  }
  // Rendu dès que c'est parti : un tour peut durer une heure.
  void stream.prompt(a.text, { echoText: a.said || a.title, by: a.by }).catch((e) => console.error("[crew]", e));
}
