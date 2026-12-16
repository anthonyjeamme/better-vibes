/**
 * Ce qu'un fil a vécu avant d'être relié à sa ligne Supabase, gardé pour la
 * rattraper au moment où le lien arrive.
 *
 * **Le trou qu'il bouche.** Une conversation n'entre dans `links` qu'à une
 * synchronisation (`remote.ts`) — un fil tout neuf l'est souvent *pendant*
 * son premier tour. Or l'état (« en cours ») et le premier message ne
 * partaient qu'à l'instant où ils arrivaient : sans ligne, ils tombaient. Le
 * téléphone montrait alors le fil « prêt » et vide jusqu'à la fin du tour, et
 * le disque ne rattrapait rien : le déroulé n'y est écrit qu'en fin de tour
 * (`persist`, `agentStream.ts`).
 *
 * Pur, sans Tauri ni Supabase : le pont (`bridge.ts`) et le fil (`thread.ts`)
 * s'en servent, `scripts/try-latelink.ts` l'exerce.
 */

export type TurnState = "running" | "ready" | "waiting";

/** Un message du fil, réduit à ce qui sert ici : qui parle, et quoi. */
interface Said {
  k: string;
  t: string;
}

/** Un tour ne dit pas cinquante messages avant d'être relié ; c'est une borne,
 *  pas une attente. */
const HOLD = 20;

export class LateLink<I extends Said> {
  private states = new Map<string, TurnState>();
  private held = new Map<string, I[]>();

  /** L'état du fil, tenu qu'il soit relié ou non. Prêt, il n'y a rien à rattraper. */
  state(conversation: string, s: TurnState) {
    if (s === "ready") this.states.delete(conversation);
    else this.states.set(conversation, s);
  }

  /** L'état à republier au moment du lien — rien si aucun tour ne tourne. */
  stateOf(conversation: string): TurnState | undefined {
    return this.states.get(conversation);
  }

  /** Un message dit pendant que le fil n'a pas encore de ligne. */
  hold(conversation: string, item: I) {
    const list = this.held.get(conversation) ?? [];
    list.push(item);
    this.held.set(conversation, list.slice(-HOLD));
  }

  /** Le tour fini sans lien : le disque porte désormais ces messages. */
  ended(conversation: string) {
    this.held.delete(conversation);
  }

  /**
   * Le fil relu du disque, complété de ce qui a été dit avant le lien — sans
   * doublon : un message que le disque a déjà (le tour a fini entre-temps)
   * n'est pas remis. Ce qui était gardé est rendu une fois, puis oublié.
   */
  merge(conversation: string, disk: I[]): I[] {
    const held = this.held.get(conversation);
    this.held.delete(conversation);
    if (!held?.length) return disk;
    const tail = disk.slice(-(held.length * 2 + 2));
    const fresh = held.filter((h) => !tail.some((d) => d.k === h.k && d.t === h.t));
    return [...disk, ...fresh];
  }
}
