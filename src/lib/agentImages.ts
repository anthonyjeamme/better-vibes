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
 * désigne aussi bien le concept que le fichier, et on ne sait pas où le
 * chercher. Une adresse web n'est pas un fichier du projet : on la laisse.
 */

/** `![légende](chemin)` — rendu sur place par le Markdown, pas en plus. */
export const MD_IMAGE = /!\[[^\]\n]*\]\(\s*<?([^)\n>]+?)>?(?:\s+"[^"]*")?\s*\)/g;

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

function keep(raw: string): string | null {
  let s = raw.trim();
  if (/^file:\/\//i.test(s)) s = s.replace(/^file:\/\/\/?/i, "");
  else if (WEB.test(s) || s.startsWith("data:")) return null;
  s = s.replace(/^[_~]+/, "");
  if (!/[/\\]/.test(s)) return null;
  // Un fragment de commande (`--out=captures/a.png`) n'est pas un chemin.
  if (/^[-=]/.test(s)) return null;
  return s;
}

/** Même fichier, même écriture : `./a/b.png` et `a\b.png` ne font qu'un. */
const same = (s: string) => s.replace(/\\/g, "/").replace(/^\.\//, "");

/** Au-delà, ce n'est plus une réponse qui montre, c'est un dossier qu'on liste. */
export const MAX = 12;

/**
 * Les chemins d'images d'un texte, dans l'ordre, sans doublon.
 *
 * `inPlace` : les images Markdown (`![…](…)`) sont exclues — le rendu les
 * dessine déjà là où elles sont écrites.
 */
export function imagePaths(text: string, { inPlace = false } = {}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string) => {
    const s = keep(raw);
    if (!s) return;
    const k = same(s);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(s);
  };

  // Les images Markdown d'abord, ôtées ensuite : leur chemin serait sinon
  // repris par les recherches suivantes.
  for (const m of text.matchAll(MD_IMAGE)) if (!inPlace) add(m[1]);
  let rest = text.replace(MD_IMAGE, " ");
  // Les chemins entre guillemets ensuite, ôtés aussi : un chemin à espaces
  // serait sinon repris en morceaux par la recherche à nu.
  for (const m of rest.matchAll(QUOTED)) add(m[1] ?? m[2]);
  rest = rest.replace(QUOTED, " ");
  for (const m of rest.matchAll(BARE)) add(m[0]);
  return out.slice(0, MAX);
}
