/**
 * Où va une barre oblique.
 *
 * Il y avait deux surfaces de saisie et deux comportements : les colonnes
 * interceptaient `/clear` et `/rename`, la conversation unique n'interceptait
 * rien du tout. Taper `/clear` au même endroit apparent envoyait donc « /clear »
 * à l'agent d'un côté et repartait de zéro de l'autre.
 *
 * Et dans les deux cas, **une commande inconnue partait quand même** : elle
 * arrivait à l'agent comme du texte, il répondait à côté, et rien ne disait
 * qu'elle n'existait pas. C'est le piège que le commentaire de `LOCAL` décrivait
 * déjà sans le refermer.
 *
 * La règle vit donc ici, et nulle part ailleurs. Les surfaces déclarent ce
 * qu'elles savent faire ; elles ne redécident pas de ce qui existe.
 */

export interface Command {
  name: string;
  hint: string;
}

/** Repartir de zéro : session neuve, contexte oublié. */
export const CLEAR: Command = {
  name: "/clear",
  hint: "repartir de zéro — session neuve",
};

/** Renommer l'onglet. N'a de sens que là où il y a un onglet à nommer. */
export const RENAME: Command = {
  name: "/rename",
  hint: "renommer cette conversation",
};

/** Ce que l'agent annonce savoir faire, tel qu'il l'annonce. */
export interface Announced {
  name: string;
  description?: string;
}

/**
 * Ce qui ressemble à une commande.
 *
 * Un seul mot, commençant par une barre, sans seconde barre : sans ce garde,
 * « /home/tony/x est cassé » serait pris pour une commande inconnue et refusé
 * alors que c'est une phrase.
 */
const LOOKS_LIKE = /^\/[A-Za-z][\w-]*$/;

/** Tout ce qui existe ici, le local d'abord — c'est lui qui gagne en cas d'homonyme. */
export function all(local: Command[], announced: Announced[]): Command[] {
  return [
    ...local,
    ...announced
      .map((c) => ({
        name: `/${c.name.replace(/^\//, "")}`,
        hint: c.description ?? "",
      }))
      .filter((c) => !local.some((l) => l.name === c.name)),
  ];
}

export type Routed =
  /**
   * À l'agent. `command` est renseigné quand c'est une **commande** annoncée :
   * elle doit alors partir seule — le harnais ne la reconnaît qu'en début de
   * message, et la situation posée devant la repousserait hors de portée — et
   * son résultat n'est pas une réponse, mais un compte rendu.
   */
  | { to: "agent"; command?: string }
  /** À nous : c'est nous qui savons le faire. */
  | { to: "local"; name: string; arg: string }
  /** Nulle part — et il faut le dire plutôt que de l'envoyer dans le vide. */
  | { to: "nowhere"; name: string; known: Command[] };

export function route(
  text: string,
  local: Command[],
  announced: Announced[]
): Routed {
  if (!text.startsWith("/")) return { to: "agent" };

  const first = text.split(/\s+/)[0];
  if (!LOOKS_LIKE.test(first)) return { to: "agent" };

  const arg = text.slice(first.length).trim();
  if (local.some((c) => c.name === first)) {
    return { to: "local", name: first, arg };
  }
  // Ce que l'agent a annoncé, il sait le traiter : on ne s'en mêle pas — mais
  // on le lui envoie nu, sinon il ne le reconnaît pas.
  if (announced.some((c) => `/${c.name.replace(/^\//, "")}` === first)) {
    return { to: "agent", command: first };
  }
  return { to: "nowhere", name: first, known: all(local, announced) };
}

/**
 * Ce qu'on propose pendant la frappe.
 *
 * **La même liste que celle qui autorise l'envoi** : proposer une chose et en
 * refuser une autre serait pire que de ne rien proposer.
 */
export function suggest(
  draft: string,
  local: Command[],
  announced: Announced[]
): Command[] {
  if (!draft.startsWith("/") || draft.includes(" ")) return [];
  return all(local, announced).filter((c) => c.name.startsWith(draft));
}
