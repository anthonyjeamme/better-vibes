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
  loading: boolean;
  /** 1 = the page's own size. */
  zoom: number;
  /** The device it is shown as (`device.rs`). Empty: the window as it is. */
  device: string;
  /** Whose sessions it has (`store/identities`). Empty: the default one. */
  identity: string;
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
  void Promise.all([
    invoke<Tab[]>("preview_tabs", { label: previewLabel() }),
    invoke<number>("preview_active", { label: previewLabel() }),
  ])
    .then(([tabs, active]) => set({ tabs, active }))
    .catch(() => {});
}

export const previewTabs = {
  select: (id: string) =>
    invoke("preview_tab_select", { label: previewLabel(), id }).catch(() => {}),

  close: (id: string) =>
    invoke("preview_tab_close", { label: previewLabel(), id }).catch(() => {}),

  /** An empty address = a fresh tab, opening on the project's bookmarks. */
  open: (url: string, projectId: string, identity = "") =>
    invoke<string>("preview_tab_open", {
      label: previewLabel(),
      url,
      projectId,
      identity,
    }),

  /**
   * Shows a tab's page as somebody else: in its place, or `beside` it.
   *
   * A page can't change cookie jar, so this closes one and opens another — what
   * was typed in it is lost, as on a reload.
   */
  become: (id: string, identity: string, beside: boolean) =>
    invoke("preview_tab_identity", { label: previewLabel(), id, identity, beside }),

  move: (id: string, to: number) =>
    invoke("preview_tab_move", { label: previewLabel(), id, to }).catch(
      () => {}
    ),

  /** Names **this tab**. Empty = give it back to what the page says. */
  rename: (id: string, name: string) =>
    invoke("preview_tab_rename", { label: previewLabel(), id, name }).catch(
      () => {}
    ),

  /** Every gesture that has a key, or belongs to the browser: see `perform`. */
  do: (what: string) => invoke("preview_do", { label: previewLabel(), what }),

  get: () => state,
};

/**
 * What a key asks for, when the keyboard is in our bar.
 *
 * The page has its own ear (`shortcut` in `preview.rs`): same gestures, same
 * names. Here the browser engine would act on **our** webview — zoom the bar,
 * reload the interface — so we also take what the page keeps for itself.
 */
export function previewShortcut(e: KeyboardEvent): string | null {
  const key = e.key.toLowerCase();
  if (e.key === "F12") return "devtools";
  if (e.key === "F5") return "reload";
  if (e.key === "F6") return "address";
  if (e.altKey && !e.ctrlKey && !e.metaKey) return key === "d" ? "address" : null;
  // Ctrl+Alt is AltGr: a letter, not a shortcut.
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  if (key === "tab") return e.shiftKey ? "previous" : "next";
  if (key === "t") return e.shiftKey ? "reopen" : "new";
  if (key === "i" && e.shiftKey) return "devtools";
  if (key === "+" || key === "=") return "zoom-in";
  if (e.shiftKey && !/^Digit[0-9]$/.test(e.code)) return null;
  if (/^Digit[1-9]$/.test(e.code) && !e.shiftKey) return `tab:${e.code.slice(5)}`;
  switch (key) {
    case "w":
    case "f4":
      return "close";
    case "pagedown":
      return "next";
    case "pageup":
      return "previous";
    case "l":
      return "address";
    case "r":
      return "reload";
    case "-":
      return "zoom-out";
    case "0":
      return "zoom-reset";
    default:
      return null;
  }
}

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
