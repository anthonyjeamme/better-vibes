/**
 * Les images qu'un agent nomme dans sa réponse.
 *
 * Un agent qui vient de prendre une capture écrit « voilà le rendu :
 * `captures/rive2/apres.png` ». Ce chemin n'était qu'un mot — sur le PC il
 * fallait l'ouvrir, sur le téléphone il ne menait nulle part. On le repère ici,
 * une fois, pour les deux : le fil du PC en fait une vignette, le pont
 * (`store/thread.ts`) en envoie une copie réduite au téléphone.
 *
 * **Plus large que `docpath`, et c'est voulu.** Là-bas, une erreur ouvre un
 * onglet sur rien ; ici, elle dessine « image introuvable » sous le message —
 * un constat, que l'humain voulait (« pas de lien mort »). L'extension reste la
 * condition qui tient : `.png`, `.jpg`, `.webp`, `.gif`, et rien d'autre.
 *
 * Il faut aussi **un séparateur** (`/` ou `\`) : `logo.png` seul dans une phrase
 * désigne aussi bien le concept que le fichier. Dans une image ou un lien
 * Markdown, en revanche, `foo.png` est bien un fichier qu'on montre : le poste
 * le cherche là où les agents rangent leurs images (`attachments.rs`, `find`).
 * Une adresse web n'est pas un fichier du projet : on la laisse.
 */

/**
 * `![légende](chemin)` et `[texte](chemin)`. Une paire de parenthèses dans le
 * chemin est permise : `capture (1).png`.
 */
const DEST = String.raw`\(\s*(?:<([^<>\n]+)>|((?:[^()<>\n]|\([^()\n]*\))+?))(\s+"[^"\n]*")?\s*\)`;
const MD_IMAGE = new RegExp(String.raw`(!\[[^\]\n]*\])` + DEST, "g");
const MD_LINK = new RegExp(String.raw`(\[(?:[^[\]\n]|\[[^\]\n]*\])*\])` + DEST, "g");
const IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;
/** Un bloc clôturé, ou du code en ligne : ce qu'on y lit est un exemple. */
const CODE = /^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1|(?![\s\S]))|`[^`\n]+`/gm;

/** Dit si une position du texte tombe dans du code. */
function codeOf(text: string): (at: number) => boolean {
  const spans = [...text.matchAll(CODE)].map((m) => [m.index, m.index + m[0].length]);
  return (at) => spans.some(([from, to]) => at >= from && at < to);
}

/**
 * Entre guillemets obliques, chevrons ou guillemets français : les espaces y
 * sont permises.
 *
 * **Les guillemets français, parce que la consigne les a fait naître.** « Entre
 * guillemets obliques » voulait dire `…` ; un agent qui écrit en français l'a
 * lu « … », collé au chemin : `«captures/pics/ru-source-v2.png»`. La recherche
 * à nu prenait le « avec le chemin, et le fichier, bien présent, était dit
 * introuvable — au PC comme au téléphone.
 */
const QUOTED =
  /[`<]([^`<>\n]+?\.(?:png|jpe?g|webp|gif))[`>]|«[\s  ]*([^«»\n]+?\.(?:png|jpe?g|webp|gif))[\s  ]*»/gi;
/** À nu dans la prose : pas d'espace, pas de ponctuation qui l'entoure. */
const BARE = /[^\s`'"()<>[\]*|«»“”‘’]+\.(?:png|jpe?g|webp|gif)(?!\w|\.\w)/gi;

const WEB = /^[a-z][a-z0-9+.-]*:\/\//i;

/** `file:///C:/a.png` → `C:/a.png` ; `file:///Users/a.png` garde sa barre. */
const unfile = (s: string) => s.replace(/^file:\/\/(?:\/(?=[a-z]:))?/i, "");

function keep(raw: string, named = false): string | null {
  let s = unfile(raw.trim());
  if (WEB.test(s) || s.startsWith("data:")) return null;
  s = s.replace(/^[_~]+/, "");
  if (!/[/\\]/.test(s) && !(named && IMAGE.test(s))) return null;
  // Un fragment de commande (`--out=captures/a.png`) n'est pas un chemin.
  if (/^[-=]/.test(s)) return null;
  return s;
}

/** Même fichier, même écriture : `./a/b.png` et `a\b.png` ne font qu'un. */
export const samePath = (s: string) => {
  let p = s;
  try {
    p = decodeURIComponent(s);
  } catch {
    /* un `%` du nom, pas un encodage */
  }
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
};

/** L'adresse d'un lien Markdown est-elle une image du poste ? */
export function localImage(url: string): boolean {
  return keep(url, true) !== null && IMAGE.test(url);
}

/**
 * Les images et liens Markdown vers une image du poste, écrits pour que le
 * Markdown les lise : `C:\a\.b\c.png` y perdait la barre devant le point (un
 * échappement), et un chemin à espaces n'était plus un lien du tout.
 */
export function fixImageLinks(text: string): string {
  // Les images d'abord : une image cliquable, `[![x](a.png)](a.png)`, est les deux.
  return [MD_IMAGE, MD_LINK].reduce((src, form) => {
    const inCode = codeOf(src);
    return src.replace(form, (all, head, angled, plain, title, at) => {
      const url = (angled ?? plain).trim();
      if (inCode(at) || !localImage(url)) return all;
      return `${head}(<${unfile(url).replace(/\\/g, "/")}>${title ?? ""})`;
    });
  }, text);
}

/** Au-delà, ce n'est plus une réponse qui montre, c'est un dossier qu'on liste. */
export const MAX = 12;

/**
 * Les chemins d'images d'un texte, dans l'ordre, sans doublon.
 *
 * `inPlace` : les images Markdown (`![…](…)`) sont exclues — le rendu les
 * dessine déjà là où elles sont écrites, et les citer de nouveau n'en fait pas
 * une seconde.
 */
export function imagePaths(text: string, { inPlace = false } = {}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string, named = false, drawn = false) => {
    const s = keep(raw, named);
    if (!s) return;
    const k = samePath(s);
    if (seen.has(k)) return;
    seen.add(k);
    if (!drawn) out.push(s);
  };

  // Les images Markdown d'abord, puis les liens, ôtés ensuite : leur chemin
  // serait sinon repris par les recherches suivantes. Ceux du code restent
  // soumis à la règle de la prose.
  const inCode = codeOf(text);
  const take = (from: string, form: RegExp, image: boolean) =>
    from.replace(form, (all, _head, angled, plain, _title, at) => {
      const url = (angled ?? plain).trim();
      if (inCode(at) || (!image && !localImage(url))) return all;
      add(url, true, image && inPlace);
      // Même longueur : les positions restent celles de `text`.
      return " ".repeat(all.length);
    });
  let rest = take(take(text, MD_IMAGE, true), MD_LINK, false);
  // Les chemins entre guillemets ensuite, ôtés aussi : un chemin à espaces
  // serait sinon repris en morceaux par la recherche à nu.
  for (const m of rest.matchAll(QUOTED)) add(m[1] ?? m[2]);
  rest = rest.replace(QUOTED, " ");
  for (const m of rest.matchAll(BARE)) add(m[0]);
  return out.slice(0, MAX);
}
