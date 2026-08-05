/**
 * Reconnaître un chemin de fichier dans ce qu'un agent a écrit.
 *
 * **Volontairement étroit.** On ne cherche pas à trouver tous les chemins : on
 * cherche à n'en inventer aucun. Un mot rendu cliquable par erreur, c'est un
 * onglet qui s'ouvre sur « fichier introuvable » — et la charte dit que rien ne
 * s'ouvre tout seul. Mieux vaut rater `README` que promettre `et/ou`.
 *
 * Trois conditions, et il faut les trois :
 *
 * - **un séparateur**, `/` ou `\` : un nom seul est trop ambigu, `package.json`
 *   dans une phrase désigne aussi bien le concept que le fichier ;
 * - **une extension**, une à cinq lettres après un point final ;
 * - **aucune espace**, et pas de `://` — une adresse est déjà traitée ailleurs,
 *   par `lib/browser`, et deux mécanismes sur le même texte se marcheraient
 *   dessus.
 *
 * La vérification que le fichier existe, elle, n'est pas ici : elle est sur le
 * disque, côté Rust, au moment où on l'ouvre. Un test d'existence par mot
 * affiché serait des centaines d'allers-retours pour colorier du texte.
 */
const PATHY = /^[^\s:*?"<>|]+[/\\][^\s:*?"<>|]*\.[A-Za-z0-9]{1,5}$/;

export function looksLikePath(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 300 || s.includes("://")) return false;
  return PATHY.test(s);
}
