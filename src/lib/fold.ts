import { useState } from "react";

/**
 * Un panneau replié, et qui s'en souvient.
 *
 * **Par projet**, parce que ce qu'on veut voir dépend de ce sur quoi on
 * travaille : on suit git de près sur un dépôt qu'on livre, jamais sur celui
 * qu'on explore. Et on rouvre là où on s'était arrêté (charte §7).
 *
 * Ouvert par défaut : un panneau replié qu'on n'a jamais replié soi-même se
 * lit comme une fonctionnalité manquante.
 *
 * L'écriture ne s'attend pas — au bout il n'y a qu'un `localStorage`, il n'y a
 * pas d'arbitrage possible (§7).
 */
export function useFold(key: string): [open: boolean, toggle: () => void] {
  const [open, setOpen] = useState(
    () => localStorage.getItem(`fold:${key}`) !== "0"
  );
  return [
    open,
    () =>
      setOpen((v) => {
        localStorage.setItem(`fold:${key}`, v ? "0" : "1");
        return !v;
      }),
  ];
}
