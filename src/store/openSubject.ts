import { useEffect } from "react";

/**
 * « Parle-moi de ce sujet » — dit depuis la colonne de droite, entendu par
 * celle qui tient les onglets.
 *
 * Le jumeau de `openConversation`, et pour la même raison : le panneau des
 * sujets ne sait pas quels onglets existent, ni comment en ouvrir un. Il sait
 * ce qu'il désigne ; l'écran des conversations sait quoi en faire — retrouver
 * le fil déjà rattaché à ce sujet, ou en ouvrir un.
 *
 * Une intention, pas un état. Si personne n'écoute — une fenêtre d'aperçu, un
 * atelier — le clic ne fait rien, et c'est la bonne réponse.
 */
/**
 * Le nom voyage avec l'identifiant, et ce n'est pas de la redondance : celui
 * qui écoute doit nommer l'onglet qu'il ouvre, et il lui faudrait sinon relire
 * le fichier des sujets pour retrouver ce que l'appelant avait déjà sous les
 * yeux.
 */
const listeners = new Set<(id: string, name: string) => void>();

export function openSubject(id: string, name: string): void {
  listeners.forEach((fn) => fn(id, name));
}

export function useOpenSubject(fn: (id: string, name: string) => void): void {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}
