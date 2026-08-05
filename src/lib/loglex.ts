/**
 * Un peu de sens dans un mur de gris.
 *
 * **Pourquoi c'est à nous de le faire.** On lance tout avec `NO_COLOR=1` et
 * `FORCE_COLOR=0` (`services.rs`) : une sortie redirigée n'est pas un terminal,
 * et la plupart des outils s'abstiennent déjà. Le rendu ANSI existe et marche,
 * mais il n'a presque jamais rien à rendre — d'où quatre cents lignes de la même
 * teinte, où l'œil ne trouve plus ni l'erreur ni le chemin.
 *
 * On aurait pu lever `NO_COLOR` à la place. On ne l'a pas fait : les couleurs
 * d'un outil sont **les siennes**, réglées pour son thème à lui, et douze outils
 * dans un même panneau donnent douze conventions qui se contredisent. Ici, un
 * chemin a la même couleur qu'il vienne de `cargo` ou de `wrangler`.
 *
 * **Ce qu'on colore, et rien d'autre :** ce qui a un sens le même partout — un
 * verdict, un chemin, une taille, un identifiant cité. Pas la prose. Une sortie
 * entièrement colorée est exactement aussi illisible qu'une sortie entièrement
 * grise, pour la raison opposée.
 */

/** Ce qu'un morceau **est**, jamais la couleur qu'il prend : le thème décide. */
export type Mark = "ok" | "bad" | "warn" | "num" | "path" | "code";

export interface Piece {
  text: string;
  mark?: Mark;
}

/**
 * Les bornes d'un mot, **accents compris**.
 *
 * `\b` de JavaScript raisonne en ASCII : le `é` d'« échec » y est un
 * non-caractère, donc `\béchec` ne peut s'accrocher qu'après une lettre — c'est
 * à dire jamais en début de mot. Les regarder soi-même est la seule façon que le
 * français soit traité comme l'anglais.
 */
const L = "(?<![\\p{L}\\p{N}_])";
const R = "(?![\\p{L}\\p{N}_])";

/**
 * Un seul balayage, une seule alternance, et **l'ordre est la règle de
 * priorité** : à chaque position, la première branche qui accroche gagne. Les
 * verdicts avant les chemins, les chemins avant les nombres — sans quoi le `1`
 * de `v0.4.4` serait une taille et `errors.log` un simple fichier.
 */
const TOKEN = new RegExp(
  [
    // Les signes, d'abord : ils ne veulent rien dire d'autre.
    "(?<ok1>[✓✔√])",
    "(?<bad1>[✗✘])",
    "(?<warn1>[⚠])",

    // Les verdicts, dans les deux langues qu'on lit ici.
    `(?<bad2>${L}(?:error|errors|erreur|erreurs|failed|failure|fail|échec|echec|panic|panicked|fatal|refusé|refuse|abandon)${R})`,
    `(?<warn2>${L}(?:warning|warnings|warn|attention|deprecated|obsolète|ignoré|skipped)${R})`,
    `(?<ok2>${L}(?:success|succeeded|succès|succes|passed|finished|compiling|compiled|built|building|complete|completed|publié|publie|ok)${R})`,

    // Un identifiant cité : c'est ce que l'outil désigne, et c'est ce qu'on
    // cherche des yeux dans un message d'erreur.
    "(?<code>`[^`\\n]+`)",

    // Un chemin. Deux formes seulement, et volontairement étroites : un
    // `and/or` au milieu d'une phrase ne doit pas devenir un fichier.
    //   - Windows absolu, reconnaissable à sa lettre de lecteur ;
    //   - tout ce qui finit par une extension, avec sa ligne et sa colonne
    //     quand un compilateur les donne.
    //
    // La barre de tête est **facultative et fait partie du chemin**. Le motif
    // exigeait un segment avant chaque séparateur, donc `/src/App.tsx`
    // s'accrochait à partir de `src` et laissait son `/` en gris : un chemin
    // absolu coupé de ce qui le rend absolu.
    "(?<path>[A-Za-z]:\\\\[^\\s\"'<>|]+" +
      "|[\\\\/]?(?:[\\w.@~-]+[\\\\/])+[\\w.@-]+\\.[A-Za-z]\\w*(?::\\d+(?::\\d+)?)?" +
      `|${L}[\\w.@-]+\\.(?:rs|ts|tsx|js|jsx|mjs|json|scss|css|toml|lock|md|exe|log|html|yml|yaml)(?::\\d+(?::\\d+)?)?${R})`,

    // Une quantité : une taille, une durée, un pourcentage. C'est le chiffre
    // qu'on relit d'un build à l'autre.
    //
    // L'espace est admis **dans** le nombre : un français écrit `1 234 kB`, et
    // le couper en deux en ferait deux quantités dont aucune n'est la bonne.
    //
    // L'ordre des unités est une règle, pas un rangement : `ms` avant `min`
    // avant `m`, sinon `1m` sort en « une minuscule m » et `120ms` en « 120
    // minutes ».
    `(?<num>${L}\\d+(?:[.,\\s]\\d+)*\\s?(?:[kKMG]?[Bo]|[kKMG]io|ms|min|m|s|h|%)${R})`,
  ].join("|"),
  "giu"
);

/** Quelle catégorie a accroché, sachant qu'il y en a exactement une. */
function markOf(groups: Record<string, string | undefined>): Mark {
  if (groups.ok1 ?? groups.ok2) return "ok";
  if (groups.bad1 ?? groups.bad2) return "bad";
  if (groups.warn1 ?? groups.warn2) return "warn";
  if (groups.code) return "code";
  if (groups.path) return "path";
  return "num";
}

/**
 * Découpe une ligne en morceaux marqués et en texte nu.
 *
 * Rend **un seul morceau sans marque** quand rien n'accroche, ce qui est le cas
 * courant : une ligne ordinaire ne doit rien coûter de plus qu'avant.
 */
export function highlight(text: string): Piece[] {
  const out: Piece[] = [];
  let at = 0;

  // `matchAll` et pas une boucle sur `exec` : `TOKEN` est global et partagé,
  // son `lastIndex` survivrait d'un appel à l'autre et sauterait une ligne sur
  // deux. Même piège que `LINK` dans `Ansi.tsx`, et il s'y est déjà produit.
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: m[0], mark: markOf(m.groups ?? {}) });
    at = m.index + m[0].length;
  }

  if (out.length === 0) return [{ text }];
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
