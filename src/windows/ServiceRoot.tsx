import { useCallback, useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import ErrorBoundary from "../components/ErrorBoundary";
import { agentIpc } from "../agentIpc";
import { hidden } from "../store/hidden";
import Workspace from "./Workspace";

/**
 * Ce que la fenêtre de service monte : les ateliers des projets que personne
 * ne montre, quand il y a du travail pour eux (`store/hidden.ts`).
 *
 * Le même `Workspace` que celui d'une fenêtre, sans rien autour : pas de barre
 * de titre, pas de réglages, personne pour les voir. C'est exprès qu'on ne
 * réécrit rien — la file des tâches, les forks, le compactage ont été réglés
 * à l'usage dans ce composant, et une seconde version « sans écran » de la
 * même logique finirait par ne plus dire la même chose.
 */

/** Un atelier caché qui n'a plus servi depuis ça se démonte. */
const IDLE_MS = 30 * 60_000;
/** À quelle cadence on regarde si une vraie fenêtre a ouvert le projet. */
const WATCH_MS = 1_500;

export default function ServiceRoot() {
  const list = useSyncExternalStore(hidden.watch, hidden.list);

  // Le moteur demande un atelier : une tâche ou un fork à lancer sur un projet
  // sans fenêtre (`service::ensure_workspace`).
  useEffect(() => {
    const un = listen<{ projectId: string }>("service://mount", (e) => {
      void hidden.mount(e.payload.projectId);
    });
    return () => void un.then((f) => f());
  }, []);

  // Rendre la main : une fenêtre vient d'ouvrir le projet, ou plus rien ne s'y
  // passe. Tant qu'un tour tourne quelque part, on ne démonte rien pour
  // inactivité — on ne sait pas dire d'ici à quel projet il appartient, et se
  // tromper tuerait un travail en cours.
  useEffect(() => {
    let turning = 0;
    const offStart = agentIpc.onTurnStart(() => {
      turning++;
      for (const p of hidden.list()) hidden.touch(p);
    });
    const offEnd = agentIpc.onTurnEnd(() => {
      turning = Math.max(0, turning - 1);
      for (const p of hidden.list()) hidden.touch(p);
    });
    const id = setInterval(async () => {
      for (const p of hidden.list()) {
        const held = await invoke<boolean>("project_held", { projectId: p }).catch(() => false);
        if (held || (turning === 0 && hidden.idleSince(p) > IDLE_MS)) hidden.unmount(p);
      }
    }, WATCH_MS);
    return () => {
      clearInterval(id);
      void offStart.then((f) => f());
      void offEnd.then((f) => f());
    };
  }, []);

  return (
    <>
      {list.map((p) => (
        <ErrorBoundary key={p} onReset={() => hidden.unmount(p)}>
          <Hidden projectId={p} />
        </ErrorBoundary>
      ))}
    </>
  );
}

const nothing = () => {};

function Hidden({ projectId }: { projectId: string }) {
  // Stable : l'atelier recharge tout quand cette fonction change.
  const loaded = useCallback(() => {
    // Les écouteurs de l'atelier se posent dans ses effets : on laisse passer
    // un rendu avant de dire qu'il est prêt à recevoir.
    setTimeout(() => hidden.loaded(projectId), 400);
  }, [projectId]);
  return <Workspace projectId={projectId} onLoaded={loaded} onWaiting={nothing} />;
}
