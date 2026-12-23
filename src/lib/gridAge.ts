/**
 * **Ce que la grille range en bas, dans « Plus d'un jour ».**
 *
 * Un fil qui n'a pas servi depuis plus de 24 h y descend — sauf s'il attend
 * encore l'humain : un plan, une question, une permission, une publication,
 * une panne, ou du travail pas commité ou pas poussé. Ceux-là restent en haut,
 * même vieux, et le bouton « Tout archiver » ne les touche jamais : on
 * archive ce qui est fini, pas ce qu'on a oublié.
 *
 * Ce qui travaille reste en haut aussi : un fil au travail n'est de toute
 * façon jamais vieux, mais on ne parie pas là-dessus.
 */
export type Family = "busy" | "needs" | "failed" | "cold" | "ready";

export function isOld(o: {
  /** Plus de 24 h sans servir. */
  stale: boolean;
  /** La famille annoncée par la tuile ; absente tant qu'elle n'a pas parlé. */
  family: Family | undefined;
  /** Le fil a quelque chose à commiter ou à pousser. */
  owes: boolean;
}): boolean {
  if (!o.stale || o.owes) return false;
  return o.family === "cold" || o.family === "ready";
}
