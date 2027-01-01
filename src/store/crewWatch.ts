import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { agentIpc } from "../agentIpc";
import { isCrew } from "../lib/crew";
import { subscribe } from "../lib/subscribe";
import { peek } from "./agentStream";

/** Une conversation ouverte par un agent autonome, et où elle en est. */
export interface CrewTalk {
  id: string;
  title: string;
  started: number;
  /** `waits` : l'agent est arrêté et demande quoi faire à l'humain. `failed` :
   *  il a dit qu'il n'avait pas pu. Finie proprement, elle est aux archives. */
  is: "busy" | "waits" | "failed" | "done";
}

/** Ce que Rust tient (`crew.rs`) : il fait foi, même pour une fenêtre ouverte
 *  en plein tour. */
interface Row {
  conversation: string;
  state: "running" | "waiting" | "done" | "cut";
  asked: boolean;
  failed: boolean;
  started: number;
}

/**
 * **Les conversations des agents autonomes d'un projet, à part des autres.**
 *
 * Une source surveillée peut en ouvrir dix dans la journée. Posées parmi les
 * conversations de l'humain, elles les noyaient : elles se lisent donc d'un
 * seul point, dans la barre de titre (`CrewStatus`). Seule celle qui attend une
 * réponse rejoint les autres.
 *
 * La plus récente d'abord.
 */
export function useCrew(projectId: string): CrewTalk[] {
  const [talks, setTalks] = useState<CrewTalk[]>([]);

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const read = async () => {
      const [listed, rows] = await Promise.all([
        invoke<{ id: string; title: string }[]>("conversations_list", { projectId }),
        invoke<Row[]>("crew_list", { projectId }),
      ]);
      if (!live) return;
      const known = new Map(rows.map((r) => [r.conversation, r]));
      const next = listed
        .filter((c) => isCrew(c.id))
        .map((c): CrewTalk => {
          const r = known.get(c.id);
          const waits = !!r?.asked || !!peek(c.id).ask;
          return {
            id: c.id,
            title: c.title,
            started: r?.started ?? 0,
            is: waits ? "waits" : r && r.state !== "done" ? "busy" : r?.failed ? "failed" : "done",
          };
        })
        .sort((a, b) => b.started - a.started);
      setTalks((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
    };
    // Un instant après : Rust note la fin d'un tour et la question posée autour
    // du moment où il l'annonce.
    const soon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void read().catch((e) => console.warn("[crew]", e)), 150);
    };
    const mine = (id: string) => isCrew(id) && soon();
    soon();
    const stops = [
      subscribe(
        listen<{ projectId: string }>("conversations://changed", (e) => {
          if (e.payload.projectId === projectId) soon();
        })
      ),
      subscribe(agentIpc.onTurnStart(mine)),
      subscribe(agentIpc.onTurnEnd(mine)),
      subscribe(agentIpc.onAsk(mine)),
      subscribe(agentIpc.onAskDone(mine)),
    ];
    return () => {
      live = false;
      window.clearTimeout(timer);
      stops.forEach((s) => s());
    };
  }, [projectId]);

  return talks;
}
