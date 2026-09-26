import { useSyncExternalStore } from "react";
import type { Task } from "../tasks";

/**
 * **Ce que l'onglet d'enchaînement lit, et ce qu'il demande.**
 *
 * L'onglet vit dans les conversations ; ce qui lance, arrête et range une tâche
 * vit dans l'atelier (`Workspace`), qui tient les créneaux. Faire descendre les
 * gestes à travers les colonnes et les cadres mettrait quatre composants entre
 * deux qui se parlent — même raison que `openTask`, mais ici il faut aussi
 * **lire** : la liste et ce qui tourne.
 *
 * L'atelier publie, l'onglet s'abonne. Pas d'atelier — une fenêtre d'aperçu —
 * et `act` reste vide : l'onglet n'a rien à proposer, ce qui est vrai.
 */
export interface ChainView {
  tasks: Task[];
  /** Les tâches en train d'être cadrées : `en_attente` sur le disque, mais
   *  un agent les lit déjà. */
  framing: ReadonlySet<string>;
  /** La file enchaîne-t-elle ? Un échec l'arrête. */
  queue: boolean;
}

export interface ChainActions {
  /** `title` : absent, c'est la première ligne de `text`. */
  send: (chain: string, text: string, confirm: boolean, title?: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  retry: (id: string) => Promise<void>;
  approve: (id: string) => void;
  /** Clore d'un coup ce que cet onglet a rendu (`a_valider`). */
  closeAll: (chain: string) => Promise<void>;
  /** Rallumer la file après un arrêt. */
  resume: () => void;
  /** Tout arrêter pour cet onglet : il se ferme. */
  halt: (chain: string) => Promise<void>;
}

let view: ChainView = { tasks: [], framing: new Set(), queue: true };
const listeners = new Set<() => void>();

export let act: ChainActions | null = null;

export const chain = {
  publish(next: ChainView) {
    view = next;
    listeners.forEach((l) => l());
  },
  bind(next: ChainActions | null) {
    act = next;
  },
};

export function useChain(): ChainView {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => view
  );
}

/**
 * **Ce qui s'arrêterait si l'on fermait maintenant.**
 *
 * `running` : un agent y travaille — en cours, ou en train de cadrer.
 * `waiting` : pas encore parti, ou arrêté sur un cadrage qu'on n'a pas validé.
 * Les rendus (`a_valider`) et les questions (`bloquee`) n'y sont pas : ils ont
 * fini leur part, et l'atelier les garde.
 *
 * `chainId` vide : toutes les tâches envoyées depuis un onglet, pour la
 * fenêtre entière.
 */
export function stakeOf(v: ChainView, chainId = "") {
  let running = 0;
  let waiting = 0;
  for (const t of v.tasks) {
    if (chainId ? t.chain !== chainId : !t.chain) continue;
    if (t.state === "en_cours" || v.framing.has(t.id)) running++;
    else if (t.state === "en_attente" || t.state === "cadrage") waiting++;
  }
  return { running, waiting };
}

export const peekChain = () => view;
