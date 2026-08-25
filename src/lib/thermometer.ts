/**
 * Trois chiffres, et rien d'autre.
 *
 * **La thèse du projet est « mieux pour moins cher », et §9 de la charte
 * demande de la mesurer plutôt que de la supposer.** L'écran de consommation
 * dit déjà ce qu'on a dépensé ; il ne dit pas si ça valait le coup. Un total
 * qui monte peut vouloir dire qu'on travaille plus, ou qu'on travaille mal, et
 * rien ne les distingue.
 *
 * Ces trois-là sont des **rapports**, donc ils répondent :
 *
 *   - **ce que coûte une unité de travail terminée.** Le coût d'exécution
 *     divisé par les tâches closes. Il baisse quand l'outil s'améliore, même si
 *     la facture monte ;
 *   - **la longueur des fils.** Le coût d'un fil monte comme le carré de sa
 *     longueur, chaque tour relisant tout ce qui précède. Mesuré sur cinq
 *     projets : 0,084 $ la réponse dans un fil de moins de cent, 0,31 $ passé
 *     mille. C'est le seul chiffre qui prévienne avant que la facture arrive ;
 *   - **les vérifications réellement cochées.** Mesuré le 25 août 2026 : 146
 *     cases écrites sur 30 tâches, zéro cochée. Une liste que personne ne coche
 *     n'est pas un filet, c'est un décor — et ce chiffre est le seul qui le
 *     dise. S'il reste à zéro maintenant que `checks` ne demande plus que ce
 *     qu'aucune commande ne couvre, c'est la section entière qu'il faut retirer.
 *
 * **Tout est dérivé, rien n'est collecté.** Les trois se calculent depuis ce que
 * l'écran a déjà en main — la consommation lue dans le stockage de Claude, et
 * les fichiers de tâches du dépôt. Aucun compteur à tenir, donc aucun compteur
 * à ne pas oublier de mettre à jour, et aucune valeur qui puisse mentir.
 *
 * **On mesure la machine, jamais la personne** (§4). Aucun de ces trois-là ne
 * compte l'activité de quelqu'un : ce sont des propriétés de l'outil. Le nombre
 * de tâches closes n'apparaît qu'au dénominateur, jamais comme un total.
 */

/** Ce qu'on lit d'un fil : combien de réponses il a produites. */
export interface ThreadCost {
  messages: number;
}

/** Ce qu'on lit d'une tâche : son état, et ses cases à cocher. */
export interface Checked {
  state: string;
  checks?: { done: boolean }[];
}

/** Les états qui comptent comme du travail terminé. */
const CLOSED = new Set(["terminee", "a_valider"]);

export interface Thermometer {
  /** Dollars par tâche close. `null` quand aucune ne l'est encore. */
  perTask: number | null;
  /** Le nombre de tâches qui font le dénominateur ci-dessus. */
  closed: number;
  /** Réponses par fil, médiane. `null` sans aucun fil. */
  median: number | null;
  /** Réponses par fil, neuvième décile — c'est là que le prix se fait. */
  p90: number | null;
  /** Cases cochées, et cases écrites. */
  done: number;
  written: number;
}

/**
 * Un quantile sur une liste déjà lue, sans interpolation.
 *
 * **Le rang le plus proche, et pas une moyenne entre deux valeurs.** Un fil et
 * demi n'existe pas : ce qu'on veut nommer ici est un fil réel, celui qu'on
 * pourra aller regarder. Interpoler donnerait un nombre plus lisse et moins
 * vrai.
 */
function quantile(sorted: readonly number[], q: number): number | null {
  if (!sorted.length) return null;
  const at = Math.min(sorted.length - 1, Math.floor(q * sorted.length));
  return sorted[at];
}

export function thermometer(
  threads: readonly ThreadCost[],
  executionCost: number,
  tasks: readonly Checked[],
): Thermometer {
  const closed = tasks.filter((k) => CLOSED.has(k.state)).length;

  // Les fils vides ne sont pas des fils : un onglet ouvert et jamais utilisé
  // tirerait la médiane vers le bas sans que rien n'ait été fait dedans.
  const lengths = threads
    .map((s) => s.messages)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);

  let done = 0;
  let written = 0;
  for (const task of tasks) {
    for (const c of task.checks ?? []) {
      written++;
      if (c.done) done++;
    }
  }

  return {
    perTask: closed > 0 ? executionCost / closed : null,
    closed,
    median: quantile(lengths, 0.5),
    p90: quantile(lengths, 0.9),
    done,
    written,
  };
}
