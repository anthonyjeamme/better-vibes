import { useSyncExternalStore } from "react";

/**
 * La colonne de gauche : l'arbre des fichiers, ouvert ou rangé.
 *
 * **Un store et non un `useState`**, pour la même raison que `bottom` : deux
 * surfaces la commandent — le clavier et, un jour, un bouton — et aucune des
 * deux ne peut atteindre l'autre.
 *
 * **Retenue par projet**, comme la colonne de droite (`panels`) : le stockage
 * local est partagé par origine, donc une clé unique ferait imposer par le
 * dernier projet fermé son choix à tous les autres.
 *
 * Et **retenue tout court**, contrairement à la barre du bas qui rouvre toujours
 * fermée. La différence n'est pas un oubli : la barre du bas s'impose — un tiers
 * d'écran de journal qu'on n'a pas demandé —, alors qu'une colonne de fichiers
 * est une disposition de travail. §7 le dit dans ce sens-là : un réglage se fait
 * une fois, pas chaque matin.
 */
const keyOf = (projectId: string) => `sidebar:files:${projectId}`;

let key = "";
let open = false;

const listeners = new Set<() => void>();

function set(next: boolean) {
  open = next;
  if (key) localStorage.setItem(key, next ? "1" : "0");
  listeners.forEach((l) => l());
}

export const sidebar = {
  /** Rattache la colonne au projet de cette fenêtre, et retrouve son état. */
  adopt: (projectId: string) => {
    const next = keyOf(projectId);
    if (next === key) return;
    key = next;
    open = localStorage.getItem(next) === "1";
    listeners.forEach((l) => l());
  },

  toggle: () => set(!open),
  close: () => set(false),
};

export function useSidebar(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => open
  );
}
