import { useEffect } from "react";

/**
 * « Ouvre cette conversation » — dit d'ailleurs, entendu par les colonnes.
 *
 * Le jumeau de `openTask`, et pour la même raison : une puce posée dans une
 * note ne sait pas quel onglet est où, ni comment l'activer. Elle sait ce
 * qu'elle désigne ; l'écran qui tient les onglets sait quoi en faire.
 *
 * Une intention, pas un état. Si personne n'écoute — une fenêtre d'aperçu, un
 * atelier sans conversation ouverte — le clic ne fait rien, ce qui est la bonne
 * réponse et ne coûte aucune garde.
 */
const listeners = new Set<(id: string) => void>();

export function openConversation(id: string): void {
  listeners.forEach((fn) => fn(id));
}

export function useOpenConversation(fn: (id: string) => void): void {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}
