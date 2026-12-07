/**
 * Ce qu'un changement venu du direct oblige à relire — et à quel rythme.
 *
 * Avant, n'importe quel changement relisait tout, tout de suite : huit
 * requêtes, dont la liste entière des conversations, chaque fois qu'un poste
 * disait « je suis là » ou qu'un agent appelait un outil. Chaque requête est
 * une ligne de journal et des octets comptés par le serveur ; un onglet resté
 * ouvert a suffi à dépasser le quota.
 *
 * Sans import : ce fichier est aussi exercé par `scripts/try-live.ts`.
 */

/** Les morceaux de l'état, relisibles un par un. `rest` : mes droits, mes
 *  organisations, les profils. */
export type Part = "machines" | "projects" | "conversations" | "asks" | "requests" | "rest";

export const ALL: readonly Part[] = ["machines", "projects", "conversations", "asks", "requests", "rest"];

const OWN: Record<string, Part> = {
  machines: "machines",
  conversations: "conversations",
  asks: "asks",
  requests: "requests",
};

/**
 * Ce qu'il faut relire quand `table` change.
 *
 * Une table qui ne décide que d'elle-même ne relit qu'elle. Un projet qui
 * apparaît ou disparaît, un droit, un partage, un membre : ce que je vois
 * ailleurs en dépend, on relit tout — comme avant.
 */
export function partsFor(table: string, event: string): readonly Part[] {
  const own = OWN[table];
  if (own) return [own];
  if (table === "projects" && event === "UPDATE") return ["projects"];
  return ALL;
}

/**
 * La ligne mise à jour, telle que le direct la porte, posée sur celle qu'on a.
 *
 * `null` quand on ne peut pas s'y fier — ligne inconnue, charge trop grosse
 * que le serveur a amputée (`errors`) — : il faut alors relire.
 *
 * Seulement les colonnes qu'on tient (`keys`), et seulement celles que la
 * charge porte : une grosse colonne inchangée n'y est pas, et l'ancienne
 * valeur reste la bonne.
 */
export function patched<T extends { id: string }>(
  rows: readonly T[],
  fresh: Record<string, unknown> | null | undefined,
  keys: readonly string[],
  errors?: unknown
): T[] | null {
  if (errors || !fresh || typeof fresh.id !== "string") return null;
  const at = rows.findIndex((r) => r.id === fresh.id);
  if (at < 0) return null;
  const next = { ...rows[at] } as Record<string, unknown>;
  for (const k of keys) if (k in fresh) next[k] = fresh[k];
  const out = rows.slice();
  out[at] = next as T;
  return out;
}

export interface Reloader {
  /** Demande une relecture. Rendue quand une relecture qui couvre la demande
   *  est finie. `urgent` : sans attendre l'écart — un geste de l'humain. */
  request: (parts: readonly Part[], urgent?: boolean) => Promise<void>;
  /** Une relecture tourne ou attend : ce qu'on poserait à la main maintenant
   *  pourrait être écrasé par elle. */
  busy: () => boolean;
  stop: () => void;
}

/**
 * Les relectures, regroupées : jamais deux à la fois, et au plus une par
 * `gap`. Ce qui est demandé pendant l'attente ou pendant une relecture part
 * dans la suivante — la dernière demande n'est jamais perdue.
 */
export function reloader(
  run: (parts: ReadonlySet<Part>) => Promise<void>,
  gap = 2_000,
  clock: () => number = Date.now,
  later: (f: () => void, ms: number) => unknown = setTimeout,
  cancel: (h: unknown) => void = (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
): Reloader {
  let pending = new Set<Part>();
  let waiting: (() => void)[] = [];
  let running = false;
  let timer: unknown = null;
  let last = -Infinity;
  let stopped = false;

  const fire = async () => {
    timer = null;
    if (stopped || running) return;
    const parts = pending;
    const done = waiting;
    pending = new Set();
    waiting = [];
    running = true;
    try {
      await run(parts);
    } catch {
      // `run` dit lui-même ce qui a échoué ; la suite ne doit pas s'arrêter.
    }
    last = clock();
    running = false;
    done.forEach((f) => f());
    if (pending.size) arm(false);
  };

  const arm = (urgent: boolean) => {
    if (stopped || running) return;
    const wait = urgent ? 0 : Math.max(0, last + gap - clock());
    if (timer !== null) {
      if (!urgent) return;
      cancel(timer);
    }
    timer = later(() => void fire(), wait);
  };

  return {
    request: (parts, urgent = false) => {
      for (const p of parts) pending.add(p);
      const told = new Promise<void>((ok) => waiting.push(ok));
      arm(urgent);
      return told;
    },
    busy: () => running || pending.size > 0,
    stop: () => {
      stopped = true;
      if (timer !== null) cancel(timer);
      waiting.forEach((f) => f());
      waiting = [];
    },
  };
}
