import { useSyncExternalStore } from "react";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { prefs } from "./prefs";

/**
 * **C'est à toi** : les fils qui attendent l'humain sans qu'il les regarde.
 *
 * Deux raisons, et elles ne pèsent pas pareil :
 * - `done` — le tour est fini, la réponse est là, rien ne presse ;
 * - `needs` — l'agent est **bloqué** sur une permission, une question ou un
 *   formulaire MCP, et il ne repartira pas sans réponse.
 *
 * On ne lève rien pour le fil qu'on a sous les yeux : la fenêtre a le focus et
 * l'onglet est affiché, l'humain voit déjà ce qui se passe. Tout le reste —
 * autre onglet, autre fenêtre, autre application — mérite qu'on le dise.
 *
 * **Par fenêtre, pas pour toute l'application.** Chaque fenêtre reçoit les
 * événements de tous les fils ; c'est l'onglet qui les montre qui appelle
 * `raise`, et un fil n'est ouvert qu'une fois. Sans ça, trois fenêtres
 * sonneraient trois fois.
 */
export type Reason = "done" | "needs";

let map: Record<string, Reason> = {};
const listeners = new Set<() => void>();

function set(next: Record<string, Reason>) {
  map = next;
  listeners.forEach((l) => l());
}

function watch(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** Le son : vide = toujours, `needs` = seulement quand l'agent attend une
 *  réponse, `off` = jamais. Vide est l'état qu'on choisit sans y penser. */
export const TURN_SOUND = "turnSound";

/** L'humain regarde-t-il cette fenêtre en ce moment ? */
export function looking(): boolean {
  return document.hasFocus();
}

/** La fenêtre de service n'a personne devant elle : ni son, ni clignotement.
 *  Ce qui attend l'humain lui arrive par le téléphone, ou par la fenêtre qu'il
 *  ouvrira. */
const unseen = getCurrentWindow().label === "service";

export function raise(id: string, reason: Reason) {
  if (unseen) return;
  const was = map[id];
  // `needs` l'emporte sur `done` : un fil bloqué reste bloqué même si un tour
  // vient de finir dessus. Et on ne resonne pas pour ce qui est déjà levé.
  if (was === reason || (was === "needs" && reason === "done")) return;
  set({ ...map, [id]: reason });
  const sound = prefs.get(TURN_SOUND);
  if (sound !== "off" && !(sound === "needs" && reason === "done")) chime(reason);
  if (!looking()) {
    // Windows fait clignoter le bouton de la barre des tâches. `Critical` tient
    // jusqu'au retour du focus ; `Informational` ne clignote qu'un instant.
    void getCurrentWindow()
      .requestUserAttention(
        reason === "needs" ? UserAttentionType.Critical : UserAttentionType.Informational
      )
      .catch(() => {});
  }
}

export function settle(id: string) {
  if (!(id in map)) return;
  const next = { ...map };
  delete next[id];
  set(next);
}

/** Retire seulement un `needs` : la question a trouvé réponse ailleurs (téléphone, autre vue). */
export function settleNeeds(id: string) {
  if (map[id] === "needs") settle(id);
}

export function useAttention(): Record<string, Reason> {
  return useSyncExternalStore(watch, () => map);
}

/**
 * Deux notes courtes, synthétisées : aucun fichier à embarquer.
 *
 * Descendantes pour `done` — ça se pose, c'est fini. Montantes et doublées pour
 * `needs` — c'est une question, et elle bloque. Les deux se distinguent sans
 * regarder l'écran, ce qui est tout leur intérêt.
 */
let ctx: AudioContext | null = null;
function chime(reason: Reason) {
  try {
    ctx ??= new AudioContext();
    const notes =
      reason === "done" ? [784, 587] : [587, 880, 587, 880];
    const step = reason === "done" ? 0.14 : 0.1;
    const t0 = ctx.currentTime + 0.01;
    notes.forEach((f, i) => {
      const o = ctx!.createOscillator();
      const g = ctx!.createGain();
      o.type = "sine";
      o.frequency.value = f;
      const at = t0 + i * step;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.12, at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, at + step * 1.6);
      o.connect(g).connect(ctx!.destination);
      o.start(at);
      o.stop(at + step * 1.7);
    });
  } catch {
    // Pas de sortie audio : le point sur l'onglet et la barre des tâches restent.
  }
}
