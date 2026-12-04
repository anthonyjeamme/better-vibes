import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

/**
 * The person's settings, shared by every surface.
 *
 * They live in the application's config folder, not in the repository: two
 * people open the same project, and “how I like to work” has no business
 * travelling with the code. See `prefs.rs`.
 *
 * Loaded **once** when the window starts. They rarely change, and reloading on
 * every read would charge a round trip per render.
 */
type Map = Record<string, string>;

let map: Map = {};
/** Writes go one after another: see `write`. */
let queue: Promise<unknown> = Promise.resolve();
let loaded = false;
/**
 * **Read, as opposed to empty.**
 *
 * Without this, `{}` means both “not read yet” and “read, nothing set” — and
 * the two lead to opposite screens: waiting, or the onboarding. It's the same
 * distinction the project list already draws between `null` and `[]`, and for
 * the same reason: something that flashes on every launch was never a state,
 * it was a missing one.
 */
let ready = false;
const listeners = new Set<() => void>();

function set(next: Map) {
  map = next;
  listeners.forEach((l) => l());
}

export const prefs = {
  load: () => {
    if (loaded) return;
    loaded = true;
    void invoke<Map>("prefs_read")
      .then(set)
      .catch(() => {})
      .finally(() => {
        ready = true;
        listeners.forEach((l) => l());
      });
  },

  write: (key: string, value: string) => {
    // The screen first: setting a preference can't be refused.
    const next = { ...map };
    if (value) next[key] = value;
    else delete next[key];
    set(next);

    // **Chained, never concurrent.** Two writes fired in the same breath — the
    // name and the profile, at the end of the onboarding — came back in no
    // particular order, and the older answer overwrote the newer state. The
    // file is safe on the Rust side; this keeps the screen honest too.
    queue = queue
      .then(() => invoke<Map>("prefs_write", { key, value }))
      .then(set)
      .catch(() => {});
  },

  get: (key: string) => map[key] ?? "",

  /** Quand les écritures en cours sont sur le disque : pour qui relit le
   *  fichier plutôt que ce qu'en garde cette fenêtre. */
  settled: () => queue.then(() => {}),

  ready: () => ready,

  /**
   * Quand le fichier a été lu. Pour ce qui tourne sans React — la fenêtre de
   * service — et ne peut donc pas attendre un rendu : lire `get` avant, c'est
   * lire « rien de réglé », et viser le serveur par défaut au lieu du sien.
   */
  whenReady: () =>
    new Promise<void>((done) => {
      prefs.load();
      if (ready) return done();
      const l = () => {
        if (!ready) return;
        listeners.delete(l);
        done();
      };
      listeners.add(l);
    }),
};

function watch(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function usePrefs(): Map {
  prefs.load();
  return useSyncExternalStore(watch, () => map);
}

/** `false` until the file has been read — never “read and empty”. */
export function usePrefsReady(): boolean {
  prefs.load();
  return useSyncExternalStore(watch, () => ready);
}

/**
 * Who is using the tool. Kept in `prefs` because it describes the person, not
 * the project: it stays on this machine and travels with nobody.
 */
export const NAME = "personName";
export const PROFILE = "personProfile";

/** What they do here. Two answers for now — see `Onboarding`. */
export type Profile = "dev" | "product";
