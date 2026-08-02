import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

/**
 * Les réglages de la personne, partagés par toutes les surfaces.
 *
 * Ils vivent dans le dossier de configuration de l'application, pas dans le
 * dépôt : deux personnes ouvrent le même projet, et « comment j'aime
 * travailler » n'a pas à voyager avec le code. Voir `prefs.rs`.
 *
 * Chargés **une fois** au démarrage de la fenêtre. Ils changent rarement, et
 * un rechargement par lecture ferait payer un aller-retour à chaque rendu.
 */
type Map = Record<string, string>;

let map: Map = {};
let loaded = false;
const listeners = new Set<() => void>();

function set(next: Map) {
  map = next;
  listeners.forEach((l) => l());
}

export const prefs = {
  load: () => {
    if (loaded) return;
    loaded = true;
    void invoke<Map>("prefs_read").then(set).catch(() => {});
  },

  write: (key: string, value: string) => {
    // L'écran d'abord : régler une préférence ne peut pas être refusé.
    const next = { ...map };
    if (value) next[key] = value;
    else delete next[key];
    set(next);
    void invoke<Map>("prefs_write", { key, value }).then(set).catch(() => {});
  },

  get: (key: string) => map[key] ?? "",
};

export function usePrefs(): Map {
  prefs.load();
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => map
  );
}

/**
 * Le déroulé, en deux densités.
 *
 * `full` montre la mécanique — appels d'outils, réflexions intermédiaires.
 * `quiet` la réduit à **une ligne vivante** pendant le tour, et ne garde
 * ensuite que ce qui se relit : ce qui a été dit, et ce qui a changé. La
 * charte le demandait déjà sans le nommer — « regarder travailler un agent est
 * précisément ce qu'on veut arrêter de faire ».
 */
export const DENSITY = "streamDensity";
export const useQuiet = () => usePrefs()[DENSITY] === "quiet";
