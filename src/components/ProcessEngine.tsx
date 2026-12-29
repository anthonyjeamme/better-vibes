import { useEffect } from "react";
import { over } from "../lib/process";
import { useAgentTurn } from "../store/agentStream";
import { openProcesses, setAsks, settled, useProcesses } from "../store/process";
import { hearActs } from "../store/processTools";

/**
 * Ce qui fait avancer les process, monté par l'atelier du projet, et par le service
 * tant qu'une tâche avance. N'affiche rien.
 *
 * Un composant par conversation attendue, parce qu'un crochet ne se met pas
 * dans une boucle — comme `Watch` dans `Workspace`.
 */
export default function ProcessEngine({ projectId }: { projectId: string }) {
  const { runs } = useProcesses(projectId);
  useEffect(() => void openProcesses(projectId), [projectId]);
  // Ce que demandent les outils : l'agent d'une conversation, l'assistant vocal.
  useEffect(() => hearActs((p) => p === projectId), [projectId]);
  return (
    <>
      {runs
        .filter((r) => r.current && !over(r))
        .map((r) => (
          <Follow key={r.current} projectId={projectId} run={r.id} talk={r.current!} />
        ))}
    </>
  );
}

function Follow({ projectId, run, talk }: { projectId: string; run: string; talk: string }) {
  const s = useAgentTurn(talk);
  // Une conversation ne sert qu'à une étape et une tentative : son dernier
  // tour est toujours le bon, même relu deux fois.
  useEffect(() => {
    if (s.turnSeq === 0 || s.inFlight > 0) return;
    void settled(projectId, run, talk, s.lastTurnText).catch(console.error);
  }, [projectId, run, talk, s.turnSeq, s.inFlight, s.lastTurnText]);
  const asks = !!(s.permission || s.elicitation || s.ask);
  useEffect(() => {
    setAsks(projectId, run, asks);
    return () => setAsks(projectId, run, false);
  }, [projectId, run, asks]);
  return null;
}
