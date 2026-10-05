import { useSyncExternalStore } from "react";

/**
 * Ce qu'une colonne de droite peut porter.
 *
 * La liste est fermée, et c'est voulu : chaque identifiant correspond à un
 * composant que l'atelier sait dessiner, et un identifiant inventé n'aurait
 * rien à montrer. Le stockage en tient compte — voir `restore`.
 */
export type PanelId =
  | "services"
  | "git"
  | "deploys"
  | "inbox"
  | "tasks"
  | "threads"
  | "subjects"
  | "quota"
  | "captures";

/** Un panneau, et s'il est affiché. L'ordre est celui du tableau. */
export interface Panel {
  id: PanelId;
  on: boolean;
}

/**
 * L'arrangement par défaut, qui est **exactement celui d'avant**.
 *
 * Personne n'a demandé à réarranger sa colonne : le réglage existe pour ceux
 * qui le veulent, pas pour obliger tout le monde à recomposer un écran qui
 * marchait. Un projet jamais ouvert s'ouvre donc comme il s'ouvrait.
 *
 * Les captures sont la seule nouveauté, et elles arrivent **éteintes** : elles
 * vivaient dans l'atelier qui vient de disparaître, l'aperçu les montre déjà,
 * et les rallumer d'office ajouterait un panneau que personne n'a demandé.
 */
const DEFAULT: Panel[] = [
  { id: "services", on: true },
  { id: "git", on: true },
  { id: "deploys", on: true },
  // Au-dessus des tâches : ce qui arrive de l'extérieur et attend qu'on décide.
  // Allumé, mais il ne dessine rien tant que rien n'attend.
  { id: "inbox", on: true },
  { id: "tasks", on: true },
  { id: "threads", on: true },
  { id: "subjects", on: true },
  { id: "quota", on: true },
  { id: "captures", on: false },
];

const KNOWN = new Set<string>(DEFAULT.map((p) => p.id));

const keyOf = (projectId: string) => `panels:${projectId}`;

/**
 * Ce qui a été rangé, remis en état de servir.
 *
 * Deux réconciliations, et les deux comptent pour la suite du programme :
 *
 * 1. **Un identifiant inconnu part.** Un panneau retiré du code laisserait sa
 *    ligne dans le stockage de tous ceux qui l'ont vu, et la modale afficherait
 *    une case à cocher qui ne commande rien.
 * 2. **Un identifiant manquant arrive**, à sa place par défaut et dans son état
 *    par défaut. Sans ça, un panneau ajouté demain serait invisible pour tous
 *    ceux qui ont déjà un arrangement enregistré — c'est-à-dire pour tout le
 *    monde sauf les nouveaux, et personne ne comprendrait pourquoi.
 */
function restore(key: string): Panel[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as
      | Panel[]
      | null;
    if (!Array.isArray(saved)) return DEFAULT;
    const kept = saved.filter(
      (p) => p && typeof p.id === "string" && KNOWN.has(p.id)
    );
    if (kept.length === 0) return DEFAULT;
    const seen = new Set(kept.map((p) => p.id));
    const out = kept.map((p) => ({ id: p.id, on: p.on !== false }));
    // Les absents reprennent leur rang d'origine : insérés à la fin, ils
    // arriveraient tous en bas quel que soit l'endroit où on les avait pensés.
    DEFAULT.forEach((d, i) => {
      if (!seen.has(d.id)) out.splice(Math.min(i, out.length), 0, { ...d });
    });
    return out;
  } catch {
    // Un stockage illisible ne doit pas priver la fenêtre de sa colonne.
    return DEFAULT;
  }
}

/** Le projet adopté. Vide tant que la fenêtre n'en regarde aucun. */
let key = "";
let state: Panel[] = DEFAULT;

const listeners = new Set<() => void>();

function emit(next: Panel[]) {
  state = next;
  // Écrit à chaque changement plutôt qu'à la fermeture : §6 dit qu'on tue
  // l'application, et une application tuée n'a pas de fermeture où sauver.
  if (key) localStorage.setItem(key, JSON.stringify(state));
  listeners.forEach((l) => l());
}

export const panels = {
  /**
   * Rattache la colonne au projet de cette fenêtre.
   *
   * **Par projet**, comme la disposition de la barre du bas : un projet qui n'a
   * ni service ni déploiement n'a aucune raison de porter les mêmes panneaux
   * qu'un autre, et le stockage local est partagé par origine — une clé unique
   * ferait imposer par le dernier projet fermé son arrangement à tous.
   */
  adopt: (projectId: string) => {
    const next = keyOf(projectId);
    if (next === key) return;
    key = next;
    emit(restore(next));
  },

  /** L'arrangement entier, tel que la modale vient de le composer. */
  set: (next: Panel[]) => emit(next),
};

export function usePanels(): Panel[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => state
  );
}
