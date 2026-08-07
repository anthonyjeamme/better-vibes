/**
 * The attachments named inside a message.
 *
 * Attaching **appends the paths to the text** — that's what the agent reads,
 * and it stays true. But re-reading a thread, a line of path answers none of
 * the questions you actually have: “did I send the right screenshot?” needs the
 * screenshot, not eighty characters of `C:\Users\…`.
 *
 * So we find them again on the way out, and show them for what they are.
 * Nothing changes in what was sent — this is a **rendering**, and it works
 * backwards on everything already written.
 *
 * Pure on purpose: it takes text and returns a list, so twenty cases can be
 * tried in a second without a window. Same reason as `report.ts`.
 */

// The extension is spelled out — the only place here where it is. It's what
// lets `node --experimental-strip-types` run this file as it is, which is the
// whole reason it lives apart. Vite and `tsc` both accept it
// (`allowImportingTsExtensions`).
import { isImage } from "./path.ts";

export type Node =
  /** Prose, newlines included. */
  | { kind: "text"; text: string }
  /** A file, and whether it stood alone on its line. */
  | { kind: "ref"; path: string; block: boolean };

/** Ours: written by `attachment_write`, `capture_shot` or the browser. */
const OURS = /\.better-vibes[\\/]/;

/** A separator and an extension. Enough to tell a path from a word. */
const LOOKS = /[\\/]/;
const EXT = /\.[a-z0-9]{2,5}$/i;

/**
 * Une adresse web n'est pas un fichier.
 *
 * `https://example.com/photo.png` satisfait les deux règles ci-dessus — un
 * séparateur, une extension d'image — et devenait donc, seul sur sa ligne, une
 * vignette pointant un fichier local qui n'a jamais existé. La pièce jointe ne
 * chargeait pas, et rien ne disait pourquoi.
 *
 * Deux caractères au moins avant le `://` : un lecteur Windows n'en a qu'un,
 * et de toute façon `C:\` n'a pas de double barre oblique.
 */
const WEB = /^[a-z][a-z0-9+.-]+:\/\//i;

/**
 * La racine d'un chemin absolu — `C:\`, `\\serveur`, `/`.
 *
 * C'est elle qui autorise les espaces, et elle seule.
 * `C:\Mes projets\…\shot.png` est un chemin entier ; « voici la capture
 * C:\x\shot.png » est une phrase qui finit par un chemin. Sans cette ancre les
 * deux seraient indiscernables, et la seconde donnerait une pièce jointe dont
 * le chemin commence par « voici ».
 */
const ROOTED = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

/**
 * Toutes les racines de la ligne, la première comprise.
 *
 * **Une seule racine, et la ligne est un chemin ; deux, et c'est une phrase.**
 * Commencer par `C:\` ne suffisait pas : « C:\a\shot.png puis encore
 * C:\b\shot.png » commence par une racine et finit par une extension, et se
 * faisait avaler en un seul chemin qui contenait le mot « puis ». Le compte est
 * ce qui les sépare, et il est exact là où une heuristique de ponctuation ne
 * l'aurait pas été.
 *
 * Ce qu'il ne rattrape pas : une ligne à racine unique qui finit malgré tout
 * sur un mot en `.png`. Elle reste possible, elle n'est pas produite par le
 * champ, et aucune règle courte ne la distingue d'un dossier à espaces.
 */
const ROOTS = /(?:^|\s)(?:[A-Za-z]:[\\/]|\\\\|\/)/g;

/** La ligne entière est-elle un chemin, espaces compris ? */
const solo = (line: string) =>
  !/\s/.test(line) || (ROOTED.test(line) && [...line.matchAll(ROOTS)].length === 1);

/**
 * A path set down in a sentence catches what surrounds it.
 *
 * `\S+` takes the punctuation with it, on both sides. Trailing was the obvious
 * one — the comma would have gone missing from the sentence. **Leading is the
 * one that bites**: `(path.png)` gave a reference whose path began with an
 * opening bracket, which points at nothing, and the bracket disappeared from
 * the line. It counted as one reference either way, so only rebuilding the text
 * and comparing showed it.
 *
 * **Le guillemet oblique compte, des deux côtés.** C'est ainsi qu'on cite un
 * chemin quand on en parle — `` `.better-vibes/attachments/…png` `` — et il est
 * le seul de ces caractères à se poser *après* l'extension : `EXT` est ancrée à
 * la fin, donc un guillemet qui reste ne rate pas seulement le nettoyage, il
 * fait échouer la reconnaissance entière. Le chemin restait alors écrit en
 * toutes lettres, sans que rien ne dise pourquoi.
 */
const LEAD = /^[([{«"'`]+/;
const TRAIL = /[.,;:!?)\]}»"'`…]+$/;

const path = (s: string) => !WEB.test(s) && LOOKS.test(s) && EXT.test(s);

/** The token without what the sentence put around it, and where it starts. */
function bare(token: string): { core: string; from: number } {
  const from = token.match(LEAD)?.[0].length ?? 0;
  return { core: token.slice(from).replace(TRAIL, ""), from };
}

/**
 * **Two rules, and the asymmetry is deliberate.**
 *
 * Alone on its line, any image counts: that's the shape attaching writes, and a
 * file dragged from the desktop is never copied — its path stays outside the
 * project. Refusing it would lose what already worked.
 *
 * Inside a sentence, only what **we** wrote. A message can perfectly well name
 * `src/lib/path.ts` in passing, and turning that into a broken chip would be a
 * worse bug than showing a path.
 */
function keeps(candidate: string, alone: boolean): boolean {
  if (!path(candidate)) return false;
  return OURS.test(candidate) || (alone && isImage(candidate));
}

/** Combien de mots au plus une fusion traverse. */
const SPAN = 6;

/**
 * Le chemin qui commence à ce mot-là, **espaces compris**.
 *
 * `\S+` coupait `C:\Mes projets\…\shot.png` en deux au premier espace, et
 * aucune des deux moitiés n'est un chemin. Sous Windows, où les dossiers
 * d'utilisateur ont des espaces par défaut, la pièce jointe restait donc
 * quatre-vingts caractères de texte brut — le cas est ordinaire, pas exotique.
 *
 * **On ne fusionne que depuis une racine.** Sans cette condition, « le dossier
 * .better-vibes/ il y a shot.png » se recollerait en un seul chemin.
 *
 * On s'arrête au premier recollage qui tient debout, et c'est le bon : `EXT`
 * est ancrée à la fin, donc un recollage qui s'arrête au milieu d'un dossier ne
 * tient jamais, et le plus court qui tient est celui qui vient de ramasser le
 * nom de fichier.
 *
 * Reste une ambiguïté qu'aucune règle ne lève : une phrase qui contient
 * `.better-vibes` **et** se termine par un mot en `.png` sera prise en entier.
 * On l'accepte — une phrase qu'on n'a jamais vue contre un cas de tous les
 * jours — et `SPAN` en borne les dégâts.
 */
function grab(
  line: string,
  tokens: RegExpExecArray[],
  i: number
): { core: string; start: number } | null {
  const first = bare(tokens[i][0]);
  const start = tokens[i].index + first.from;
  if (keeps(first.core, false)) return { core: first.core, start };
  if (!ROOTED.test(first.core)) return null;

  for (let j = i + 1; j < tokens.length && j - i < SPAN; j++) {
    const core = bare(
      line.slice(start, tokens[j].index + tokens[j][0].length)
    ).core;
    if (keeps(core, false)) return { core, start };
  }
  return null;
}

/**
 * There was a `mention()` / `resolve()` pair here, writing and reading `[#1]`
 * in the field. The field is an editor now: a named attachment is a node, and
 * it hands back its own path (`composer/Composer.tsx`). Nothing writes that
 * syntax any more — so nothing here reads it.
 *
 * What survives is this half, which never depended on the field: a message,
 * once sent, is a string, and the transcript has to find the files in it again.
 */
export function parseRefs(text: string): Node[] {
  const out: Node[] = [];

  // Consecutive prose merges back into one node: the render sees paragraphs,
  // not the shreds the scan left behind.
  const say = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += t;
    else out.push({ kind: "text", text: t });
  };

  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const nl = i < lines.length - 1 ? "\n" : "";
    const alone = line.trim();

    // Les espaces ne sont admis qu'à une ligne qui est un chemin **en entier**
    // et non une phrase qui en contient un — voir `solo`.
    if (alone && solo(alone)) {
      const { core } = bare(alone);
      // Alone **and** bare: `(shot.png)` on its own line is a sentence, not an
      // attachment, and the brackets would have nowhere to go.
      if (core === alone && keeps(core, true)) {
        out.push({ kind: "ref", path: core, block: true });
        say(nl);
        return;
      }
    }

    let at = 0;
    const tokens = [...line.matchAll(/\S+/g)];
    for (let i = 0; i < tokens.length; i++) {
      // Déjà avalé par une fusion partie d'un mot précédent. Le cas n'existait
      // pas tant qu'une référence tenait dans un seul mot.
      if (tokens[i].index < at) continue;
      const found = grab(line, tokens, i);
      if (!found) continue;
      say(line.slice(at, found.start));
      out.push({ kind: "ref", path: found.core, block: false });
      at = found.start + found.core.length;
    }
    say(line.slice(at) + nl);
  });

  return out;
}
