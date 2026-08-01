/**
 * L'horodatage du travail. **Un seul générateur, ici.**
 *
 * Il y en avait deux — `sv-SE` pour les tâches, `fr-FR` pour les captures — et
 * les deux atterrissaient dans le même fichier : `created` en ISO, `updated` en
 * JJ/MM/AAAA. Deux formats dans un en-tête, c'est un tri qui casse et une date
 * qu'aucun lecteur ne sait comparer.
 *
 * Le format est celui qui se trie tel quel, comme du texte : `2026-07-31T19:23:50`.
 * Heure locale — c'est celle que l'humain lit dans l'interface, et une heure
 * UTC dans un fichier qu'on relit à la main est une source d'erreur permanente.
 *
 * `sv-SE` n'est pas une coquetterie : c'est la locale dont le format court
 * *est* l'ISO. Le système sait formater dans le bon fuseau, pas nous.
 */
export const stamp = () =>
  new Date().toLocaleString("sv-SE").replace(" ", "T");

/**
 * Le même instant, réduit à ce qui peut servir d'identifiant de fichier.
 *
 * Dérivé du timbre plutôt que tiré au hasard : la date suffit à distinguer, et
 * elle donne en prime un classement chronologique gratuit dans le dossier.
 */
export const stampId = (s: string = stamp()) =>
  s.replace(/[^0-9]/g, "");

/**
 * Un titre lisible tiré d'une dictée.
 *
 * Les remarques prises à la voix arrivent en transcription brute — hésitations,
 * doubles espaces, phrases qui repartent. Tronquer à 120 signes donnait des
 * titres coupés en plein mot, et une liste de tâches qu'on ne pouvait plus
 * parcourir. On garde la première phrase, entière, et on coupe sur un mot.
 *
 * Ce n'est pas un résumé — c'en est un extrait propre. Le texte complet reste
 * dans la demande de la tâche : rien n'est perdu.
 */
export function shortTitle(text: string, max = 70) {
  const flat = text.replace(/\s+/g, " ").trim();
  const stop = flat.search(/[.!?](\s|$)/);
  const first = stop > 0 ? flat.slice(0, stop) : flat;
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}
