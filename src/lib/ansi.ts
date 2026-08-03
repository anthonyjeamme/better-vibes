/**
 * Les couleurs d'un terminal, rendues plutôt que jetées.
 *
 * Un service colore sa sortie avec des séquences SGR — `ESC[32m` pour du vert,
 * `ESC[38;5;3m` pour la troisième couleur d'une palette de 256. Le panneau les
 * affichait telles quelles : l'octet `ESC` se dessine en carré, et une ligne
 * devenait illisible pour de la couleur qu'on ne montrait même pas.
 *
 * On les lit donc. La sortie est une liste de tronçons avec leur style — pas du
 * HTML, pas des classes : ce fichier ne sait rien de l'écran, ce qui le rend
 * éprouvable avec `node --experimental-strip-types`.
 *
 * **On ne rend pas les couleurs du terminal telles quelles.** Rouge pur et vert
 * pur dans une interface volontairement désaturée jureraient ; les noms sont
 * traduits en variables de thème (`--ansi-*`), qui les ramènent dans le même
 * registre que le reste, et dans les deux thèmes. Les couleurs exactes — 256
 * niveaux et vraies couleurs — n'ont pas de nom : elles passent en clair, parce
 * que quelqu'un qui écrit `38;2;255;0;0` a demandé ce rouge-là.
 */

/** Les huit couleurs nommées, et leurs versions vives. */
export type Named =
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white";

const NAMES: Named[] = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
];

export interface Style {
  /** Un nom de thème (`red`, `brightCyan`) ou une couleur exacte (`#a0c8ff`). */
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface Span extends Style {
  text: string;
}

/**
 * La couleur d'une palette de 256, en clair.
 *
 * Les seize premières sont les couleurs nommées : on les rend par leur nom pour
 * qu'elles suivent le thème. Au-delà, c'est un cube de 6×6×6 puis une rampe de
 * gris — des valeurs précises, qu'on ne réinterprète pas.
 */
function xterm(n: number): string | undefined {
  if (n < 8) return NAMES[n];
  if (n < 16) return bright(NAMES[n - 8]);
  if (n < 232) {
    const c = n - 16;
    const step = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return hex(step(Math.floor(c / 36) % 6), step(Math.floor(c / 6) % 6), step(c % 6));
  }
  if (n < 256) {
    const v = 8 + (n - 232) * 10;
    return hex(v, v, v);
  }
  return undefined;
}

const bright = (name: Named) => `bright${name[0].toUpperCase()}${name.slice(1)}`;

const hex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("")}`;

/**
 * Applique une suite de paramètres SGR à un style.
 *
 * Les paramètres se lisent en séquence et **s'accumulent** : `1;31` est gras et
 * rouge. Ceux qu'on ne connaît pas sont ignorés en silence — un terminal fait
 * pareil, et refuser une ligne entière parce qu'un attribut est exotique serait
 * perdre le message pour la mise en forme.
 */
function apply(style: Style, params: number[]): Style {
  const out: Style = { ...style };

  for (let i = 0; i < params.length; i++) {
    const p = params[i];

    if (p === 0) {
      // Tout tombe. C'est ce que la plupart des lignes émettent en fin.
      for (const k of Object.keys(out)) delete out[k as keyof Style];
    } else if (p === 1) out.bold = true;
    else if (p === 2) out.dim = true;
    else if (p === 3) out.italic = true;
    else if (p === 4) out.underline = true;
    else if (p === 22) {
      delete out.bold;
      delete out.dim;
    } else if (p === 23) delete out.italic;
    else if (p === 24) delete out.underline;
    else if (p >= 30 && p <= 37) out.fg = NAMES[p - 30];
    else if (p >= 90 && p <= 97) out.fg = bright(NAMES[p - 90]);
    else if (p === 39) delete out.fg;
    else if (p >= 40 && p <= 47) out.bg = NAMES[p - 40];
    else if (p >= 100 && p <= 107) out.bg = bright(NAMES[p - 100]);
    else if (p === 49) delete out.bg;
    else if (p === 38 || p === 48) {
      // Une couleur étendue mange les paramètres qui suivent : `5;n` pour une
      // palette de 256, `2;r;g;b` pour une vraie couleur. Sans avancer `i`, on
      // relirait `5` comme « clignotant » et `3` comme « italique ».
      const where = p === 38 ? "fg" : "bg";
      if (params[i + 1] === 5) {
        const c = xterm(params[i + 2]);
        if (c) out[where] = c;
        else delete out[where];
        i += 2;
      } else if (params[i + 1] === 2) {
        out[where] = hex(params[i + 2], params[i + 3], params[i + 4]);
        i += 4;
      }
    }
  }
  return out;
}

/**
 * Une ligne, découpée en tronçons stylés.
 *
 * Les séquences qui ne colorent pas — déplacer le curseur, effacer, poser un
 * titre de fenêtre — sont retirées sans laisser de trace : elles n'ont aucun
 * sens dans un panneau qui ne fait que dérouler du texte.
 */
export function parseAnsi(line: string): Span[] {
  const out: Span[] = [];
  let style: Style = {};
  let text = "";

  const flush = () => {
    if (text) out.push({ text, ...style });
    text = "";
  };

  let i = 0;
  while (i < line.length) {
    const c = line[i];

    if (c !== "\x1b") {
      text += c;
      i++;
      continue;
    }

    const next = line[i + 1];

    if (next === "[") {
      // Paramètres, puis un octet final entre `@` et `~`.
      let j = i + 2;
      while (j < line.length && !(line[j] >= "\x40" && line[j] <= "\x7e")) j++;
      const body = line.slice(i + 2, j);
      const final = line[j];
      if (final === "m") {
        flush();
        // `ESC[m` sans paramètre vaut `ESC[0m`, et une place vide vaut zéro.
        style = apply(
          style,
          body === "" ? [0] : body.split(";").map((p) => (p === "" ? 0 : Number(p)))
        );
      }
      i = j + 1;
      continue;
    }

    if (next === "]") {
      // Titre de fenêtre, lien cliquable : terminés par BEL ou par `ESC \`.
      let j = i + 2;
      while (j < line.length && line[j] !== "\x07") {
        if (line[j] === "\x1b") {
          j++;
          break;
        }
        j++;
      }
      i = j + 1;
      continue;
    }

    // Séquence à deux caractères, ou un `ESC` seul en fin de ligne.
    i += next === undefined ? 1 : 2;
  }

  flush();
  return out;
}

/**
 * La même ligne, sans rien de ce qu'un terminal aurait interprété.
 *
 * Bâti sur l'analyseur plutôt qu'écrit à côté : deux façons de reconnaître une
 * séquence finiraient par ne plus reconnaître les mêmes. Sert à ce qui **lit**
 * plutôt qu'à ce qui affiche — une question posée à l'agent sur une sortie de
 * service lui envoyait les échappements, qu'il paie en contexte pour du bruit.
 */
export function stripAnsi(line: string): string {
  return parseAnsi(line)
    .map((s) => s.text)
    .join("");
}
