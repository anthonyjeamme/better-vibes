import { useSyncExternalStore } from "react";

/**
 * Comment on regarde ses conversations : en colonnes, ou en grille.
 *
 * **Un store**, parce que la bascule vit dans la barre de titre et que ce
 * qu'elle bascule vit dans l'atelier : aucun des deux n'atteint l'autre.
 *
 * **Retenue pour toute l'application**, pas par projet : c'est une façon de
 * travailler, pas une disposition propre à un dépôt. Celui qui pilote ses fils
 * en grille le fait partout.
 */
export type ConvView = "columns" | "grid";

const KEY = "conv:view";

let view: ConvView =
  localStorage.getItem(KEY) === "grid" ? "grid" : "columns";

const listeners = new Set<() => void>();

export function setConvView(next: ConvView) {
  if (next === view) return;
  view = next;
  localStorage.setItem(KEY, next);
  listeners.forEach((l) => l());
}

export function useConvView(): ConvView {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => view
  );
}
