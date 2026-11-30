import { useSyncExternalStore } from "react";

/**
 * **Une boucle tenue par nous, pas par Claude Code.**
 *
 * Le `/loop` de Claude Code repose sur un réveil que le CLI se programme
 * lui-même (`ScheduleWakeup`, `CronCreate`) ; à travers l'adaptateur ACP, rien
 * ne le relance, et la boucle s'arrête au premier tour. Ici c'est l'interface
 * qui tient le minuteur : elle renvoie le même message quand le délai est
 * écoulé **et** que l'agent ne travaille pas.
 *
 * Le délai part de la fin du tour précédent, jamais de son envoi : un tour long
 * ne se fait pas suivre d'un autre dans la seconde, et les tours ne
 * s'empilent pas.
 *
 * En mémoire seulement : fermer better-vibes arrête la boucle. Rien ne repart
 * dans ton dos au démarrage.
 */
export interface Loop {
  text: string;
  minutes: number;
  /** S'arrête quand la réponse contient ce texte (sans casse). Vide : jamais. */
  until: string;
  /** Nombre de tours au plus. 0 : sans limite. */
  max: number;
  /** Tours déjà envoyés. */
  n: number;
  /**
   * Quand le prochain tour est dû, en ms. `null` : un tour de la boucle est
   * parti et on attend qu'il finisse — le décompte repart à sa fin.
   */
  due: number | null;
}

export type LoopSettings = Pick<Loop, "text" | "minutes" | "until" | "max">;

const loops = new Map<string, Loop>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const loop = {
  peek: (key: string): Loop | null => loops.get(key) ?? null,

  /** Démarre — ou modifie : les tours déjà faits restent comptés. Le premier
   *  part dès que l'agent est libre. */
  start(key: string, s: LoopSettings) {
    const was = loops.get(key);
    loops.set(key, { ...s, n: was?.n ?? 0, due: was?.due === null ? null : Date.now() });
    emit();
  },

  stop(key: string) {
    if (loops.delete(key)) emit();
  },

  /** Un tour de la boucle vient de partir. */
  sent(key: string) {
    const l = loops.get(key);
    if (!l) return;
    loops.set(key, { ...l, n: l.n + 1, due: null });
    emit();
  },

  /**
   * Un tour vient de rendre la main. Rend `true` quand la boucle s'arrête là —
   * phrase trouvée ou dernier tour fait.
   */
  handed(key: string, answer: string): boolean {
    const l = loops.get(key);
    if (!l) return false;
    // Pas encore parti : le tour qui finit n'est pas le nôtre, et le premier
    // reste dû dès que l'agent est libre.
    if (l.n === 0) return false;
    const met = !!l.until.trim() && answer.toLowerCase().includes(l.until.trim().toLowerCase());
    if (met || (l.max > 0 && l.n >= l.max)) {
      loops.delete(key);
      emit();
      return true;
    }
    // Repart de la fin de **ce** tour, qu'il vienne de la boucle ou de toi : un
    // message à la main entre deux tours repousse le suivant.
    loops.set(key, { ...l, due: Date.now() + l.minutes * 60_000 });
    emit();
    return false;
  },
};

export function useLoop(key: string): Loop | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => loops.get(key) ?? null
  );
}
