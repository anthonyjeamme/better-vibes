import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

/**
 * The person's picture, read once and shared.
 *
 * It ends up beside every message you've written, so a conversation of forty
 * turns would ask for it forty times. It changes about once in the life of an
 * installation — one read, one copy, and everyone watches the same one.
 *
 * `null` means “no picture”, `undefined` means “not read yet”. The interface
 * needs both: initials are a fallback, not a loading state, and drawing them
 * for a tenth of a second before a photograph appears is a flicker.
 */
let src: string | null | undefined;
let loading = false;
const listeners = new Set<() => void>();

function set(next: string | null) {
  src = next;
  listeners.forEach((l) => l());
}

function load() {
  if (loading) return;
  loading = true;
  void invoke<string | null>("avatar_read")
    .then((v) => set(v ?? null))
    .catch(() => set(null));
}

export const avatar = {
  /** Opens the native picker. Returns what is in place afterwards. */
  pick: async () => {
    const next = await invoke<string | null>("avatar_pick");
    set(next ?? null);
    return next;
  },

  clear: async () => {
    await invoke("avatar_clear");
    set(null);
  },
};

export function useAvatar(): string | null | undefined {
  load();
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => src
  );
}
