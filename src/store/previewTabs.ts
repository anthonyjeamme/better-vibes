import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useSyncExternalStore } from "react";

export interface Tab {
  id: string;
  url: string;
  title: string;
  /** The name given to this tab. Volatile: it dies with it. */
  name: string;
  /** A fresh tab: no page, our home screen occupies the frame. */
  home: boolean;
}

interface State {
  tabs: Tab[];
  active: number;
}

/**
 * The preview window's tabs.
 *
 * They live in **Rust**, not here: it owns the webviews, so it knows what
 * exists. This module is only a mirror fed by the event — hence the complete
 * absence of local state, and the fact that the tab bar and the content can't
 * diverge.
 */
let state: State = { tabs: [], active: 0 };
const listeners = new Set<() => void>();
let wired = false;

/** The window's label: our webview carries the `-chrome` suffix. */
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
  // First fill: the event only arrives on the next change.
  void invoke<Tab[]>("preview_tabs", { label: previewLabel() })
    .then((tabs) => set({ tabs, active: state.active }))
    .catch(() => {});
}

export const previewTabs = {
  select: (id: string) =>
    invoke("preview_tab_select", { label: previewLabel(), id }).catch(() => {}),

  close: (id: string) =>
    invoke("preview_tab_close", { label: previewLabel(), id }).catch(() => {}),

  /** An empty address = a fresh tab, opening on the project's bookmarks. */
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

  /** Names **this tab**. Empty = give it back to what the page says. */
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
