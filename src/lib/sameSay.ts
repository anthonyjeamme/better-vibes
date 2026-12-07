/**
 * « Je l'ai déjà dit » : ce qu'un poste a publié la dernière fois, pour que le
 * battement de chaque minute ne le réécrive pas à l'identique.
 *
 * Trois gardes, parce qu'un poste qui se tait à tort ne se voit pas :
 * - seule une publication **complète et réussie** compte (`told`) ;
 * - le moindre changement de ce qu'il y a à dire donne une autre clé ;
 * - passé `every`, on redit tout quand même — la base a pu perdre une ligne
 *   sans que le poste le sache.
 *
 * Pur : `remote.ts` s'en sert, `scripts/try-samesay.ts` l'exerce.
 */
export class SameSay {
  private last: string | null = null;
  private at = 0;
  private every: number;

  constructor(every: number) {
    this.every = every;
  }

  /** Ce qu'il y a à dire, réduit à une clé comparable. Le compte et la
   *  machine en font partie : en changer, c'est tout redire. */
  key(owner: string, machine: string, projects: unknown): string {
    return JSON.stringify([owner, machine, projects]);
  }

  /** Rien de neuf, et la dernière publication complète est assez récente. */
  same(key: string, now: number): boolean {
    return this.last === key && now - this.at < this.every && now >= this.at;
  }

  told(key: string, now: number) {
    this.last = key;
    this.at = now;
  }

  forget() {
    this.last = null;
  }
}
