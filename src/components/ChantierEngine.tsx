import { useEffect } from "react";
import { running } from "../lib/chantier";
import { peek, useAgentTurn } from "../store/agentStream";
import { ended, lastWords, openChantiers, useChantiers } from "../store/chantier";

/** Écoute la fin des tours de chef. Monté à côté de `ProcessEngine`, n'affiche rien. */
export default function ChantierEngine({ projectId }: { projectId: string }) {
  const { list } = useChantiers(projectId);
  useEffect(() => void openChantiers(projectId), [projectId]);
  return (
    <>
      {list.map((c) => {
        const turn = running(c);
        return turn && <Follow key={turn.id} projectId={projectId} id={c.id} talk={turn.id} />;
      })}
    </>
  );
}

function Follow({ projectId, id, talk }: { projectId: string; id: string; talk: string }) {
  const s = useAgentTurn(talk);
  useEffect(() => {
    if (s.turnSeq === 0 || s.inFlight > 0) return;
    const { text, error } = lastWords(peek(talk).entries);
    // Le dernier message d'abord : ce qu'il écrit entre deux outils n'est pas la réponse.
    const reply = text || s.lastTurnText.trim() || error;
    void ended(projectId, id, talk, reply, !!error).catch(console.error);
  }, [projectId, id, talk, s.turnSeq, s.inFlight, s.lastTurnText]);
  return null;
}
