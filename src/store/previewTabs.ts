import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useSyncExternalStore } from "react";

export interface Tab {
  id: string;
  url: string;
  title: string;
  /** Le nom donné à cet onglet-ci. Volatile : il meurt avec lui. */
  name: string;
  /** Onglet neuf : pas de page, c'est notre accueil qui occupe le cadre. */
  home: boolean;
}

interface State {
  tabs: Tab[];
  active: number;
}

/**
 * Les onglets de la fenêtre d'aperçu.
 *
 * Ils vivent dans **Rust**, pas ici : c'est lui qui possède les webviews, donc
 * lui qui sait ce qui existe. Ce module n'est qu'un miroir alimenté par
 * l'événement — d'où l'absence totale d'état local, et le fait que la barre
 * d'onglets et le contenu ne peuvent pas diverger.
 */
let state: State = { tabs: [], active: 0 };
const listeners = new Set<() => void>();
let wired = false;

/** L'étiquette de la fenêtre : notre webview porte le suffixe `-chrome`. */
export const previewLabel = () =>
  getCurrentWebview().label.replace(/-chrome$/, "");

function set(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

function wire() {
  if (wired) return;
  wired = true;
  void listen<State>("preview://tabs", (e) => set(e.payload));
  // Premier remplissage : l'événement n'arrive qu'au prochain changement.
  void invoke<Tab[]>("preview_tabs", { label: previewLabel() })
    .then((tabs) => set({ tabs, active: state.active }))
    .catch(() => {});
}

export const previewTabs = {
  select: (id: string) =>
    invoke("preview_tab_select", { label: previewLabel(), id }).catch(() => {}),

  close: (id: string) =>
    invoke("preview_tab_close", { label: previewLabel(), id }).catch(() => {}),

  /** Adresse vide = un onglet neuf, qui s'ouvre sur les favoris du projet. */
  open: (url: string, projectId: string) =>
    invoke<string>("preview_tab_open", {
      label: previewLabel(),
      url,
      projectId,
    }),

  move: (id: string, to: number) =>
    invoke("preview_tab_move", { label: previewLabel(), id, to }).catch(
      () => {}
    ),

  /** Nomme **cet onglet-ci**. Vide = on le rend à ce que la page dit. */
  rename: (id: string, name: string) =>
    invoke("preview_tab_rename", { label: previewLabel(), id, name }).catch(
      () => {}
    ),

  get: () => state,
};

export function usePreviewTabs(): State {
  wire();
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state
  );
}
