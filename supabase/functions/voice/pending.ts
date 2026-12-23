/**
 * **Ce que devient un texte d'`envoyer` dans une conversation existante**,
 * décidé sur ce que la base dit À L'INSTANT DE L'ENVOI — pas sur ce que
 * l'assistant a lu avant : un plan peut apparaître entre les deux.
 *
 * Deux issues, jamais une troisième :
 * - une demande de l'agent attend l'humain (plan, question, publication) :
 *   rien ne part, et on rend ce qu'elle demande, à lire à l'humain ; seul
 *   `repondre`, après sa décision, y répond ;
 * - rien n'attend : le texte part en message, et la phrase dit sans
 *   ambiguïté qu'aucun plan n'a été validé.
 *
 * `envoyer` ne répond jamais à une demande : c'est ce qui validait, avant le
 * 21/12, un plan que l'humain n'avait pas pu voir.
 *
 * Pur, sans base : `scripts/try-plan-race.ts` le rejoue.
 */
export type Genre = "plan" | "push" | "question" | "permission";

export interface Pending {
  genre: Genre;
  /** Ce qu'elle demande, déjà rédigé pour l'assistant. */
  text: string;
}

export type State = "running" | "waiting" | "ready" | string | null;

export type Verdict = { kind: "blocked"; say: string } | { kind: "sent"; note: string };

export function verdict(asks: Pending[], state: State, where: string): Verdict {
  // Une permission ne bloque pas un message : elle ne se répond que par une
  // de ses options.
  const rows = asks.filter((q) => q.genre !== "permission");
  if (rows.length) {
    const plan = rows.some((q) => q.genre === "plan");
    const head = plan
      ? `Rien n'est parti, et aucun plan n'a été validé : dans ${where}, un plan est affiché et attend la validation de l'humain.`
      : `Rien n'est parti : dans ${where}, l'agent attend une réponse de l'humain.`;
    return {
      kind: "blocked",
      say: [
        head,
        ...rows.map((q) => q.text),
        "Lis-le-lui, puis, une fois sa décision dite, réponds avec repondre (pour un plan : valider vrai ou faux, et ce qu'il a dit en texte). Ce qu'il voulait envoyer peut partir dans ce texte.",
      ].join("\n"),
    };
  }
  const note =
    state === "running"
      ? "Il se glisse dans son tour en cours : il le lit en travaillant, et s'il prépare un plan, il en tiendra compte. Aucun plan n'attendait de validation : rien n'a été validé."
      : state === "waiting"
        ? "Aucun plan ni question n'attendait : rien n'a été validé. Il attend en revanche une permission, à trancher avec repondre."
        : "";
  return { kind: "sent", note };
}
