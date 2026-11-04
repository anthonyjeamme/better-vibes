import { useEffect } from "react";

/**
 * « Passe cette tâche en onglet » — dit depuis la fiche ou l'enchaînement,
 * entendu par les conversations, seules à savoir ouvrir un onglet.
 *
 * Le jumeau d'[`openDoc`](./openDoc.ts), et pour la même raison : une
 * intention, pas un état. Personne n'écoute — une fenêtre d'aperçu — et le
 * geste ne fait rien, ce qui est juste.
 *
 * `title` voyage avec : c'est le libellé de l'onglet, et les conversations
 * n'ont pas la liste des tâches pour le relire.
 */
const listeners = new Set<(id: string, title: string) => void>();

export function openTaskTab(id: string, title: string): void {
  listeners.forEach((fn) => fn(id, title));
}

export function useOpenTaskTab(fn: (id: string, title: string) => void): void {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}
