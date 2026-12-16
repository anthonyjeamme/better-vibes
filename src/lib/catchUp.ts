/**
 * Les tours qu'une fenêtre a manqués en se branchant au flux.
 *
 * `agent://turn-start` ne s'entend qu'une fois, et seulement de qui écoute déjà.
 * Une fenêtre qui se branche pendant un tour reçoit ses morceaux — les outils,
 * le texte — sans avoir jamais reçu son départ : la grille le donnait pour
 * terminé pendant que l'agent commitait et poussait. Une fois à l'écoute, elle
 * demande à Rust quels tours sont en cours (`agent_turning`) et les rouvre.
 *
 * **Le piège est l'entre-deux.** La réponse est une photo prise pendant que les
 * événements continuent d'arriver : un tour qui finit pendant la question
 * serait rouvert par la photo, et resterait ouvert pour toujours — tout ce
 * qu'on écrit ensuite ferait la queue derrière. Alors un fil dont on a entendu
 * un départ ou une fin pendant la question est laissé à ces événements-là :
 * eux sont à jour, la photo ne l'est plus.
 */
export class CatchUp {
  private open: Set<string> | null = null;

  /** La question part : on note dès maintenant ce qu'on entend. */
  begin() {
    this.open = new Set();
  }

  /** Un départ ou une fin de tour, entendu pour ce fil. */
  heard(key: string) {
    this.open?.add(key);
  }

  /**
   * Les fils à rouvrir, avec combien de tours : ceux que Rust dit en cours,
   * que cette fenêtre croit au repos, et dont rien n'a bougé entre-temps.
   */
  settle(
    turning: Record<string, number>,
    inFlightOf: (key: string) => number
  ): [string, number][] {
    const moved = this.open ?? new Set<string>();
    this.open = null;
    return Object.entries(turning).filter(
      ([key, n]) => n > 0 && !moved.has(key) && inFlightOf(key) === 0
    );
  }
}
