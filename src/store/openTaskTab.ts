import { useEffect } from "react";

/**
 * « Passe cette tâche en onglet » — dit depuis la fiche, l'enchaînement ou un
 * chantier (`process` : la tâche est alors celle d'un process),
 * entendu par les conversations, seules à savoir ouvrir un onglet.
 *
 * Le jumeau d'[`openDoc`](./openDoc.ts), et pour la même raison : une
 * intention, pas un état. Personne n'écoute — une fenêtre d'aperçu — et le
 * geste ne fait rien, ce qui est juste.
 *
 * `title` voyage avec : c'est le libellé de l'onglet, et les conversations
 * n'ont pas la liste des tâches pour le relire.
 */
type Kind = "task" | "process";
type Open = (id: string, title: string, kind: Kind) => void;
const listeners = new Set<Open>();

export function openTaskTab(id: string, title: string, kind: Kind = "task"): void {
  listeners.forEach((fn) => fn(id, title, kind));
}

export function useOpenTaskTab(fn: Open): void {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}
