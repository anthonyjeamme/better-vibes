import { looksLikePath } from "./docpath.ts";

/**
 * Ce qu'un morceau de code entre guillemets obliques *nomme*.
 *
 * Un message d'agent en contient trente : des chemins, des fichiers, des
 * fonctions, des variables, des bouts de valeur. Tous rendus pareil, ils
 * forment une seule texture grise qu'il faut lire mot à mot pour retrouver « et
 * ce fichier-là, c'était lequel ? ». Deux teintes suffisent à défaire ça —
 * *ceci est un fichier*, *ceci est un appel* — et le reste garde le gris, ce
 * qui est la condition pour que les deux autres signalent encore.
 *
 * **Même doctrine que [`docpath`](./docpath.ts) : plutôt rater que se
 * tromper.** Colorier n'ouvre rien et ne casse donc rien, mais un `props.map`
 * peint en bleu-fichier ment sur ce qu'il est, et le lecteur perd la confiance
 * qui fait toute l'utilité de la couleur. D'où la liste d'extensions ci-dessous
 * plutôt qu'un « point suivi de trois lettres » : sans séparateur de chemin
 * pour trancher, `console.log` et `serveur.log` s'écrivent exactement pareil.
 */
export type CodeKind = "file" | "call" | null;

/** Les extensions qu'on accepte de reconnaître dans un nom seul. Absentes
 *  exprès : `log`, `env`, `id`, `map` — ce sont d'abord des propriétés d'objet
 *  dans la prose d'un agent, et un fichier ensuite. Un chemin complet, lui,
 *  n'a pas besoin de cette liste : le `/` a déjà tranché. */
const EXT =
  /\.(tsx?|jsx?|mjs|cjs|jsonc?|rs|go|py|rb|php|java|kt|swift|cs|cpp|scss|sass|css|html|vue|svelte|astro|sql|sh|ps1|bat|mdx?|txt|toml|ya?ml|xml|csv|lock|pdf|png|jpe?g|gif|webp|svg|ico)$/i;

/** Un nom de fichier, avec sa ligne éventuelle : `resolve_particle.rs:408`.
 *  Le suffixe est la façon dont les agents citent un endroit, et le laisser
 *  dehors reviendrait à colorier une occurrence sur deux. */
const NAMED = /^([^\s"<>|]*[A-Za-z][^\s"<>|]*?)(:\d+){0,2}$/;

/** Un appel : `getUnderlineRule()`, `Object.keys()`. Les parenthèses sont le
 *  signal — un identifiant nu est trop souvent une variable, un mot-clé ou un
 *  fragment de valeur pour qu'on prétende savoir. */
const CALL = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*\(\)$/;

export function codeKind(text: string): CodeKind {
  const s = text.trim();
  if (!s || s.length > 300 || s.includes("://")) return null;
  if (looksLikePath(s)) return "file";
  const named = NAMED.exec(s);
  if (named && EXT.test(named[1])) return "file";
  if (CALL.test(s)) return "call";
  return null;
}
