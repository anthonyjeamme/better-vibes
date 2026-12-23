/**
 * **Un message arrivé pendant qu'un plan attend n'est pas la réponse au plan.**
 *
 * Le connecteur vocal vérifie qu'aucun plan n'attend avant d'envoyer
 * (`supabase/functions/voice/pending.ts`). Mais l'agent peut afficher son plan
 * juste après cette vérification : le message arrive alors au poste avec un
 * plan ouvert, que l'humain n'a pas encore vu. Glissé tel quel dans le fil,
 * l'agent le lisait comme la réponse à son plan (« Katana », 20/12).
 *
 * Le poste le dit donc à l'agent, sous le message : le plan reste ouvert, et
 * seule la réponse de l'humain à ce plan le tranche.
 *
 * Pur : `scripts/try-plan-race.ts` le rejoue.
 */
export const NOT_AN_ANSWER =
  "(Ce message n'est pas une réponse à ton plan : il est arrivé pendant que ton plan attendait, et l'humain ne l'a pas encore tranché. Ne le considère pas comme validé. Tiens compte du message, et si ton plan doit changer, propose-le à nouveau.)";

export function withPlanNote(text: string, planOpen: boolean): string {
  return planOpen ? `${text}\n\n${NOT_AN_ANSWER}` : text;
}
