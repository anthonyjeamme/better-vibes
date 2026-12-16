import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Pushed } from "../components/PushConfirm";
import { GIT_PUSHED } from "./agentStream";

/**
 * Les envois en cours, hors de la fenêtre qui les a lancés.
 *
 * **Un store et non l'état de `PushConfirm`** : la fenêtre se ferme au clic,
 * l'envoi continue, et c'est le panneau Git qui le montre — puis rouvre la
 * fenêtre si on le lui demande. Ni l'un ni l'autre ne peut tenir ce qui doit
 * survivre aux deux.
 *
 * Un envoi par dépôt. Réussi, il disparaît : le dépôt n'a plus rien à pousser
 * et le panneau le dit déjà. Refusé ou en échec, il reste, pour qu'on puisse
 * lire pourquoi en rouvrant.
 */
export interface Push {
  state: "running" | "refused";
  /** Ce que git a écrit, dans l'ordre. La dernière ligne dit où il en est. */
  lines: string[];
  /** Le refus, ou l'erreur. Présent quand `state` vaut `refused`. */
  outcome: Pushed | null;
  error: string | null;
}

const keyOf = (projectId: string, repo: string) => `${projectId}\u0000${repo}`;

let pushes = new Map<string, Push>();
const listeners = new Set<() => void>();

function put(key: string, next: Push | null) {
  pushes = new Map(pushes);
  if (next) pushes.set(key, next);
  else pushes.delete(key);
  listeners.forEach((l) => l());
}

// La progression vient de Rust ligne par ligne ; on la range sous son dépôt.
void listen<{ projectId: string; repo: string; line: string }>(
  "git://push-progress",
  ({ payload }) => {
    const key = keyOf(payload.projectId, payload.repo);
    const cur = pushes.get(key);
    if (cur?.state !== "running") return;
    put(key, { ...cur, lines: [...cur.lines, payload.line].slice(-200) });
  }
);

/**
 * Lance l'envoi et rend la main tout de suite. `onDone` est appelé à la fin
 * réelle — c'est là, et pas au clic, qu'on peut dire « Poussé ».
 */
export function startPush(
  projectId: string,
  repo: string,
  head: string,
  onDone?: (done: Pushed | null, error: string | null, lines: string[]) => void
) {
  const key = keyOf(projectId, repo);
  if (pushes.get(key)?.state === "running") return;
  put(key, { state: "running", lines: [], outcome: null, error: null });
  invoke<Pushed>("git_push", { projectId, repo, head })
    .then((done) => {
      if (done.status === "pushed") {
        put(key, null);
        window.dispatchEvent(new Event(GIT_PUSHED));
      } else {
        const lines = pushes.get(key)?.lines ?? [];
        put(key, { state: "refused", lines, outcome: done, error: null });
      }
      onDone?.(done, null, pushes.get(key)?.lines ?? []);
    })
    .catch((e) => {
      const lines = pushes.get(key)?.lines ?? [];
      put(key, { state: "refused", lines, outcome: null, error: String(e) });
      onDone?.(null, String(e), lines);
    });
}

/** Oublie un refus déjà lu — à la réouverture, l'écran relit tout. */
export function forgetPush(projectId: string, repo: string) {
  const key = keyOf(projectId, repo);
  if (pushes.get(key)?.state === "refused") put(key, null);
}

export function usePush(projectId: string, repo: string): Push | undefined {
  const key = keyOf(projectId, repo);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => pushes.get(key)
  );
}

/** Tous les envois d'un projet, pour le panneau qui en liste les dépôts. */
export function usePushes(): ReadonlyMap<string, Push> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => pushes
  );
}

export const pushOf = (all: ReadonlyMap<string, Push>, projectId: string, repo: string) =>
  all.get(keyOf(projectId, repo));
