import { useEffect } from "react";

/**
 * “Open that task” — said from anywhere, heard by the one screen that can.
 *
 * A task's record needs handlers only the workshop has: running it, ticking a
 * check, closing it. So a chip buried in a conversation can't open it itself —
 * and threading a callback down from the workshop through the columns, the
 * thread, the transcript and the markdown would put six components in the way
 * of a fact that concerns two.
 *
 * It's an **intent, not a state**: nothing to read, nothing to store, nothing
 * that can go stale. Someone asks, whoever is able answers. If no screen is
 * listening — a preview window, say — the click does nothing, which is the
 * right behaviour and costs no guard.
 */
const listeners = new Set<(id: string) => void>();

export function openTask(id: string): void {
  listeners.forEach((fn) => fn(id));
}

export function useOpenTask(fn: (id: string) => void): void {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}
