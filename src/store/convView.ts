import { useSyncExternalStore } from "react";

/**
 * Comment on regarde son travail : en colonnes, en grille, par chantiers, ou par
 * tâches de process.
 *
 * **Un store**, parce que la bascule vit dans la barre de titre et que ce
 * qu'elle bascule vit dans l'atelier : aucun des deux n'atteint l'autre.
 *
 * **Retenue pour toute l'application**, pas par projet : c'est une façon de
 * travailler, pas une disposition propre à un dépôt. Celui qui pilote ses fils
 * en grille le fait partout.
 */
export type ConvView = "columns" | "grid" | "work" | "process";

/** Posées par-dessus les conversations, qui restent dessous. */
const OVER: ConvView[] = ["work", "process"];

const KEY = "conv:view";
/** La disposition des conversations sous ces vues-là : on y revient. */
const UNDER = "conv:under";

const read = (key: string): ConvView => {
  const v = localStorage.getItem(key);
  return v === "grid" || v === "work" || v === "process" ? v : "columns";
};

let view: ConvView = read(KEY);

const listeners = new Set<() => void>();

export function setConvView(next: ConvView) {
  if (next === view) return;
  if (OVER.includes(next) && !OVER.includes(view)) localStorage.setItem(UNDER, view);
  view = next;
  localStorage.setItem(KEY, next);
  listeners.forEach((l) => l());
}

/** Quitter les chantiers ou les process pour les conversations, disposées comme avant. */
export function leaveWork() {
  if (OVER.includes(view)) setConvView(read(UNDER) === "grid" ? "grid" : "columns");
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
