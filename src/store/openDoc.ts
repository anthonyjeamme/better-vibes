import { useEffect } from "react";

/**
 * « Ouvre ce fichier » — dit depuis n'importe où, entendu par l'écran qui peut.
 *
 * Le jumeau de [`openTask`](./openTask.ts) et d'`openConversation`, et pour la
 * même raison : un chemin cliqué vit au fond d'un fil, à cinq composants de
 * celui qui sait ouvrir un onglet. Faire redescendre une fonction de rappel à
 * travers les colonnes, le cadre, le déroulé et le markdown mettrait cinq
 * intermédiaires sur la route d'un fait qui n'en concerne que deux.
 *
 * **Une intention, pas un état** : rien à lire, rien à ranger, rien qui puisse
 * devenir faux. Si aucun écran n'écoute — une fenêtre d'aperçu — le clic ne
 * fait rien, ce qui est le bon comportement et ne coûte aucune garde.
 */
const listeners = new Set<(path: string) => void>();

export function openDoc(path: string): void {
  listeners.forEach((fn) => fn(path));
}

export function useOpenDoc(fn: (path: string) => void): void {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}
