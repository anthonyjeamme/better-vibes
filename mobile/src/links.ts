// Copie de `src/lib/links.ts` : l'app du téléphone se construit seule.
/** Les adresses web d'un texte écrit tel quel, pour les rendre cliquables.
 *  La ponctuation qui les suit est à la phrase, pas à l'adresse. */
export function splitLinks(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  let end = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"«»]+/gi)) {
    let url = m[0].replace(/[.,;:!?'’]+$/, "");
    // « (voir https://exemple.fr) » : la parenthèse n'a pas été ouverte dedans.
    while (/[)\]]$/.test(url) && !/[([]/.test(url)) url = url.slice(0, -1).replace(/[.,;:!?'’]+$/, "");
    if (m.index > end) out.push({ text: text.slice(end, m.index) });
    out.push({ text: url, href: url });
    end = m.index + url.length;
  }
  if (end < text.length) out.push({ text: text.slice(end) });
  return out;
}
