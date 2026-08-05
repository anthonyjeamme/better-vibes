import { useSyncExternalStore } from "react";

/** What a tab is showing. One kind for now; the shape is the extension point. */
export type Target = { kind: "logs"; id: string; name: string };

/**
 * The bar at the bottom: what the machine is saying.
 *
 * It exists for a reason of **width**, not of taste. A service's output was
 * rendered inside the side panel — three hundred pixels — so a build log wrapped
 * every thirty characters and a stack trace became a paragraph. No amount of
 * styling fixes that; a log needs the window.
 *
 * **Tabs, because you compare.** A build that fails and the server that was
 * supposed to answer it are two outputs read one against the other; opening
 * one to lose the other turns reading into remembering. So the bar holds a
 * list, and the same row of tabs as the browser and the conversations — you
 * only learn a gesture once.
 *
 * Its state is shared rather than local because two surfaces drive it: the
 * service list opens tabs, the keyboard toggles the bar, and neither can reach
 * the other. Unlike `openTask` this really is **state** — it stays open, it has
 * a height, it holds a list — so it's a store and not an event.
 */
const KEY = "bottom:height";

interface State {
  open: boolean;
  tabs: Target[];
  /** The tab on screen. Empty when there is none. */
  active: string;
  height: number;
}

let state: State = {
  open: false,
  tabs: [],
  active: "",
  // Remembered, like every other size you drag: a layout adjustment is made
  // once, not on every launch (§7).
  height: Number(localStorage.getItem(KEY)) || 240,
};

const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

export const bottom = {
  /**
   * Show a service's output.
   *
   * Three cases, and they're the three a single button can have: it isn't open
   * yet, so it opens; it's open behind another, so it comes to the front; it's
   * already the one you're looking at, so the button puts it away. Anything
   * else would be a button that lies about its own state.
   */
  logs: (id: string, name: string) => {
    const known = state.tabs.some((t) => t.id === id);
    if (known && state.open && state.active === id) return set({ open: false });
    set({
      open: true,
      active: id,
      tabs: known ? state.tabs : [...state.tabs, { kind: "logs", id, name }],
    });
  },

  /**
   * Montrer une sortie **sans jamais la refermer**.
   *
   * Le jumeau de `logs`, et la différence est tout le sujet : `logs` est un
   * bouton, donc il bascule — appuyer deux fois range ce qu'on vient d'ouvrir.
   * Ici personne n'appuie. C'est l'agent qui lance une commande, et une seconde
   * commande pendant qu'on lit la première refermerait la barre au moment
   * précis où elle a le plus à dire.
   *
   * Un geste bascule ; une nouvelle se montre.
   */
  show: (id: string, name: string) => {
    const known = state.tabs.some((t) => t.id === id);
    set({
      open: true,
      active: id,
      tabs: known ? state.tabs : [...state.tabs, { kind: "logs", id, name }],
    });
  },

  select: (id: string) => set({ active: id }),

  /**
   * Closes a tab. The last one takes the bar with it — an empty bar holding
   * its height for nothing is a strip you'd have to close a second time.
   */
  closeTab: (id: string) => {
    const at = state.tabs.findIndex((t) => t.id === id);
    const tabs = state.tabs.filter((t) => t.id !== id);
    if (tabs.length === 0) return set({ tabs, active: "", open: false });
    // The neighbour on the left, failing that the one on the right: the eye
    // stays where the closed tab was rather than jumping to the end.
    const next = tabs[Math.max(0, at - 1)];
    set({ tabs, active: state.active === id ? next.id : state.active });
  },

  move: (id: string, to: number) => {
    const from = state.tabs.findIndex((t) => t.id === id);
    if (from < 0 || to < 0 || to >= state.tabs.length) return;
    const tabs = [...state.tabs];
    tabs.splice(to, 0, ...tabs.splice(from, 1));
    set({ tabs });
  },

  close: () => set({ open: false }),

  /**
   * The keyboard's gesture: back to what it was.
   *
   * With nothing ever opened there is nothing to show, and a bar that opened
   * on an empty strip would be a shortcut that appears to do nothing.
   */
  toggle: () => {
    if (state.tabs.length === 0) return;
    set({ open: !state.open });
  },

  resize: (height: number) => {
    set({ height });
    localStorage.setItem(KEY, String(Math.round(height)));
  },
};

export function useBottom(): State {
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
