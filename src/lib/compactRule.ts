/**
 * Faut-il compacter ce fil maintenant, et au nom de quoi.
 *
 * **Une fenêtre, pas un seuil.** La règle du silence existe pour une seule
 * raison : le cache de prompt tient une heure, et compacter avant l'échéance se
 * paie en lecture (×0,1) au lieu de la réécriture (×2) que coûtera la reprise à
 * froid. Passé l'heure, il n'y a plus rien à sauver — le cache est expiré, et
 * compacter relit le fil entier au prix plein pour produire un résumé que
 * personne n'a demandé. La condition a donc deux bords, et celui du haut est
 * aussi important que celui du bas.
 *
 * Le bord du haut manquait. Une nuit de veille sur un Mac l'a montré : la
 * machine se réveille seule pour sa maintenance, le balayage repart, le silence
 * mesuré vaut alors six heures — ce qui satisfaisait « au moins cinquante
 * minutes » — et trois conversations de 335 000 à 895 000 jetons sont parties
 * en compactage à 2 h du matin, sur un cache expiré, jusqu'à épuiser deux
 * fenêtres de session entières sans rien produire.
 *
 * **Pourquoi la taille, elle, ne regarde pas l'heure.** Un fil trop gros sera
 * réécrit au prix plein de toute façon, au prochain message ; le couper ne fait
 * qu'avancer une dépense due, et la rend plus petite pour la suite. Le silence
 * n'a pas cette excuse : froid, son bénéfice est nul et son coût entier.
 *
 * **Ici et pas dans le composant** parce que c'est la seule partie décidable
 * sans processus, sans réglages sur disque et sans React — donc la seule qu'un
 * banc d'essai puisse tenir. C'est ce qui manquait le jour où le bord du haut a
 * été oublié.
 */

/**
 * Le cache de prompt tient une heure, et **chaque appel la relance**.
 *
 * Un fil ne refroidit donc pas parce qu'il est vieux, mais parce que personne ne
 * lui a parlé. C'est l'âge du dernier décompte qui **est** la température.
 *
 * Soixante minutes est le TTL étendu que Claude Code demande ; ce n'est pas à
 * nous de le changer.
 */
export const COLD_TTL = 60 * 60 * 1000;

/** Ce qu'on sait d'un fil au moment de décider. */
export interface Weight {
  /** Le contexte du dernier tour compté, en jetons. */
  used: number;
  /** L'horodatage de ce tour. `0` quand le fil n'a pas parlé depuis l'ouverture. */
  at: number;
  /**
   * Le dernier tour fini était un compactage, sans tour normal depuis.
   *
   * `used` date alors d'avant la coupe : un compactage ne renvoie pas de
   * décompte. Sans ce garde, la règle de taille relisait ce vieux poids et
   * relançait `/compact` chaque minute sur un fil déjà résumé.
   */
  compacted?: boolean;
}

/** Ce que les réglages du projet décident du compactage automatique. */
export interface Rule {
  /** Minutes de silence avant de couper. `0` : la règle est éteinte. */
  idle: number;
  /** Poids à partir duquel on coupe, quelle que soit l'heure. `0` : éteinte. */
  ceiling: number;
  /** Poids en dessous duquel le silence ne déclenche rien. */
  floor: number;
}

/** La règle qui a tranché, ou rien du tout. */
export type Why = "size" | "idle";

/**
 * **La taille passe en premier quand les deux sont vraies.** Elle pèse environ
 * 40 % de la facture mesurée contre 7 % pour le silence : c'est elle qu'on a
 * voulu couper, et c'est elle que la ligne « auto » doit nommer au survol.
 */
export function whyCompact(w: Weight, rule: Rule, now: number): Why | null {
  // Rien de neuf depuis le dernier résumé : ni la taille ni le silence n'ont
  // de quoi couper. Avant les deux règles, parce que le poids lu est périmé.
  if (w.compacted) return null;
  if (rule.ceiling > 0 && w.used >= rule.ceiling) return "size";
  if (rule.idle <= 0 || !w.at || w.used < rule.floor) return null;

  // Négatif quand l'horodatage du fil devance l'horloge du panneau — elle
  // n'avance qu'à la minute. Aucun des deux bords n'est alors satisfait, ce qui
  // est la bonne réponse : ce fil vient de parler.
  const silence = now - w.at;
  return silence >= rule.idle * 60_000 && silence < COLD_TTL ? "idle" : null;
}
