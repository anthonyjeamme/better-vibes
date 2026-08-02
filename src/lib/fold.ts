import { useState } from "react";

/**
 * A folded panel, that remembers being folded.
 *
 * **Per project**, because what you want to see depends on what you're
 * working on: you follow git closely on a repository you ship, never on one
 * you're exploring. And you reopen where you left off (charter §7).
 *
 * Open by default: a folded panel nobody folded reads as a missing
 * feature.
 *
 * Writing is never waited on — at the far end there is only a `localStorage`,
 * so there is nothing to arbitrate (§7).
 */
export function useFold(key: string): [open: boolean, toggle: () => void] {
  const [open, setOpen] = useState(
    () => localStorage.getItem(`fold:${key}`) !== "0"
  );
  return [
    open,
    () =>
      setOpen((v) => {
        localStorage.setItem(`fold:${key}`, v ? "0" : "1");
        return !v;
      }),
  ];
}
