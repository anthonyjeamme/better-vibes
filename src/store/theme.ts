import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

export type Theme = "dark" | "light";

/**
 * Dark or light, and where that choice lives.
 *
 * **In `localStorage`, not in `prefs.rs`** — and that isn't a second home for
 * personal settings, it's the one constraint the rest don't have: a theme has
 * to be applied **before the first paint**. `prefs.rs` is a file read over an
 * IPC round trip; waiting for it would show a dark window for a tenth of a
 * second and then flip it, on every window opened. The locale is here for the
 * same reason, and for no other.
 *
 * It is **mirrored** into `prefs.rs` all the same, because Rust needs it: a
 * window is created with a background colour before its webview exists, and
 * Rust can't read `localStorage`. One writer, two readers — a cache, not a
 * second rule.
 */
const KEY = "theme";

let current: Theme =
  (localStorage.getItem(KEY) as Theme) ??
  // The system's choice, honoured once. After that the explicit choice wins —
  // same rule as the language.
  (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");

const listeners = new Set<(t: Theme) => void>();

/**
 * Everything hangs off this attribute: `theme.scss` redefines the ramp under
 * `[data-theme="light"]`, and `color-scheme` tells the engine to draw its own
 * scrollbars and native controls to match.
 */
function paint(): void {
  document.documentElement.dataset.theme = current;
}

paint();

export function theme(): Theme {
  return current;
}

export function setTheme(next: Theme): void {
  current = next;
  localStorage.setItem(KEY, next);
  paint();
  listeners.forEach((fn) => fn(next));
  // The mirror for Rust. It can fail — an unwritable config folder — without
  // any consequence for the screen, which has already changed.
  void invoke("prefs_write", { key: KEY, value: next }).catch(() => {});
}

export function useTheme(): Theme {
  const [value, set] = useState(current);
  useEffect(() => {
    listeners.add(set);
    return () => {
      listeners.delete(set);
    };
  }, []);
  return value;
}
