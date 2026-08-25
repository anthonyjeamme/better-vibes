/**
 * Qui a le droit de partir maintenant.
 *
 * **La moitié mécanique de l'ordonnanceur** (`docs/ordonnanceur.md`). Répartir
 * n'est pas un problème de jugement, c'est un problème de comptabilité : qui
 * tient quoi, qui peut donc démarrer. Confier ça à un modèle coûterait des
 * jetons à chaque décision, rendrait deux réponses différentes pour le même
 * état, et se tromperait d'une façon qui **corrompt** — deux agents dans les
 * mêmes fichiers. Le modèle qualifie en amont, en posant le `domain` d'une
 * tâche ; ici, on ne fait que compter.
 *
 * > **Le modèle propose, le code alloue. Le modèle ne tient jamais de verrou.**
 *
 * ## Le verrou porte le nom du domaine
 *
 * Même primitive que pour les services, où `locks` est une liste de noms : deux
 * choses qui partagent un nom ne tournent pas ensemble, deux choses qui n'en
 * partagent aucun tournent en parallèle. Une seule différence, et elle est
 * essentielle — un service qui bute sur un verrou est **refusé**, une tâche est
 * **remise en file**. Même arithmétique, réponse opposée à la collision.
 *
 * ## Un verrou n'est pas une barrière de sécurité
 *
 * C'est ce qu'il ne faut pas se tromper, parce que ça décide du niveau de
 * rigueur exigé. Deux agents qui écrivent le même fichier ne se corrompent pas
 * : ils produisent un conflit de fusion, c'est-à-dire un événement normal,
 * visible, réparable. Git est déjà l'arbitre.
 *
 * Un verrou de domaine **évite une fusion coûteuse**, il ne prévient pas un
 * désastre. C'est une heuristique, et une heuristique a le droit de se tromper
 * — c'est précisément ce qui achète la souplesse. Si le verrou protégeait, il
 * faudrait prédire juste, donc tout prévoir à l'avance.
 *
 * ## Le cas nul est le cas normal
 *
 * Un projet sans `domains.json` a **un seul domaine implicite** : tout se
 * sérialise, rien ne casse, et on n'a perdu qu'un parallélisme qu'on n'avait
 * pas. Une tâche sans domaine, pareil — elle peut toucher n'importe quoi, donc
 * elle attend d'être seule. La charte dit qu'un domaine se gagne : le code doit
 * traiter l'absence comme l'état par défaut, jamais comme une configuration
 * manquante.
 */

/** Le nom du verrou que prend une tâche à qui personne n'a donné de zone. */
export const EVERYWHERE = "*";

/** Ce qu'il faut savoir d'une tâche pour l'allouer, et rien de plus. */
export interface Footprinted {
  id: string;
  domain?: string[];
}

/**
 * Les verrous que prend une tâche.
 *
 * `known` ferme le vocabulaire : une zone qui n'est plus déclarée ne vaut pas
 * verrou, sinon un `domains.json` qu'on remanie laisserait des tâches
 * s'attendre sur un nom que plus personne ne porte. Passer une liste vide —
 * un projet sans domaines — ramène tout le monde au verrou universel, ce qui
 * est exactement la sérialisation qu'on veut là-bas.
 */
export function locksOf(task: Footprinted, known: readonly string[]): string[] {
  const set = new Set(known);
  const held = (task.domain ?? []).map((d) => d.trim()).filter((d) => set.has(d));
  return held.length ? held : [EVERYWHERE];
}

/**
 * Cette tâche peut-elle partir pendant que celles-là tournent ?
 *
 * Rend le verrou qui bloque, ou `null` si la voie est libre — le nom plutôt
 * qu'un booléen, parce que l'écran a besoin de dire *ce qui* retient, comme le
 * fait déjà le refus côté services.
 *
 * `EVERYWHERE` bloque et est bloqué par tout le monde, y compris par lui-même :
 * il n'y a rien à intersecter, une tâche qui peut aller partout croise
 * forcément une tâche qui va quelque part.
 */
export function blockedBy(
  task: Footprinted,
  running: readonly Footprinted[],
  known: readonly string[],
): string | null {
  const mine = locksOf(task, known);
  for (const other of running) {
    if (other.id === task.id) continue;
    const theirs = locksOf(other, known);
    if (mine.includes(EVERYWHERE) || theirs.includes(EVERYWHERE)) {
      // Le verrou universel n'a pas de nom utile à montrer : ce qui retient,
      // c'est l'autre tâche, pas une zone. On rend celle des deux qui est
      // nommée quand il y en a une — c'est elle qui parle à l'écran.
      const named = theirs.find((l) => l !== EVERYWHERE) ?? mine.find((l) => l !== EVERYWHERE);
      return named ?? EVERYWHERE;
    }
    const clash = mine.find((l) => theirs.includes(l));
    if (clash) return clash;
  }
  return null;
}

/**
 * La prochaine à partir, parmi celles qui attendent.
 *
 * **On saute, on ne s'arrête pas.** Une tâche bloquée par une zone occupée ne
 * gèle pas la file : la suivante qui touche autre chose passe devant, et la
 * bloquée repartira quand sa zone se libère. S'arrêter au premier obstacle
 * rendrait le parallélisme inutile — il suffirait d'une grosse tâche en tête
 * pour tout sérialiser derrière elle.
 *
 * L'ordre d'entrée est conservé pour tout le reste : réordonner le tableau
 * reste la commande, et l'ordonnanceur n'a pas à avoir d'avis sur les
 * priorités.
 */
export function schedulable<T extends Footprinted>(
  waiting: readonly T[],
  running: readonly Footprinted[],
  known: readonly string[],
  slots: number,
): T[] {
  const out: T[] = [];
  // Les élues comptent comme occupantes pour celles qui suivent : sans ça, deux
  // tâches de la même zone partiraient dans le même battement.
  const busy: Footprinted[] = [...running];
  for (const task of waiting) {
    if (busy.length >= slots) break;
    if (blockedBy(task, busy, known)) continue;
    out.push(task);
    busy.push(task);
  }
  return out;
}
