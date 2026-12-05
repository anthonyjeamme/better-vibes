/**
 * **Combien de colonnes, et quelle largeur de carte**, pour `n` conversations
 * dans une largeur donnée.
 *
 * La règle : jusqu'à trois, une seule rangée — deux ou trois cartes côte à
 * côte se comparent d'un regard. Au-delà, le plus proche d'un carré (4 → 2×2,
 * 5 et 6 → 3 colonnes, 7 à 9 → 3, 10 à 16 → 4) : une grille équilibrée se lit
 * mieux qu'une longue bande. La largeur a le dernier mot — une fenêtre
 * étroite retire des colonnes plutôt que d'écraser les cartes.
 *
 * La carte s'élargit pour remplir, jusqu'à un plafond : une carte seule a le
 * droit d'être grande, pas de traverser l'écran.
 */
export const GAP = 14;
export const MIN_CARD = 240;

export function maxCardOf(n: number): number {
  return n <= 1 ? 520 : 400;
}

export function gridLayout(n: number, width: number): { cols: number; card: number } {
  const count = Math.max(1, n);
  const fit = Math.max(1, Math.floor((width + GAP) / (MIN_CARD + GAP)));
  const ideal = count <= 3 ? count : Math.ceil(Math.sqrt(count));
  const cols = Math.max(1, Math.min(ideal, fit));
  const room = Math.floor((width - GAP * (cols - 1)) / cols);
  const card = Math.max(Math.min(MIN_CARD, width), Math.min(maxCardOf(count), room));
  return { cols, card };
}
