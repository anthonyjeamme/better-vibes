import { useMemo, type CSSProperties, type ReactNode } from "react";
import { parseAnsi, type Span } from "../lib/ansi";
import { highlight } from "../lib/loglex";
import getClassName from "../lib/classname";
import { LINK, openUrl } from "../lib/browser";
import styles from "./Ansi.module.scss";

const cn = getClassName(styles);

/**
 * Un nom de thème devient une variable, une couleur exacte se pose telle quelle.
 *
 * `brightRed` → `var(--ansi-bright-red)`. Passer par une variable est ce qui
 * fait suivre le thème : les mêmes logs se relisent en clair comme en sombre
 * sans que rien ne soit recalculé.
 */
function colour(v: string | undefined): string | undefined {
  if (!v) return undefined;
  if (v.startsWith("#")) return v;
  return `var(--ansi-${v.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()})`;
}

function styleOf(s: Span): CSSProperties {
  return {
    color: colour(s.fg),
    background: colour(s.bg),
    // 600 et non 700 : la police du panneau est étroite, et le vrai gras y
    // devient une tache avant d'être une emphase.
    fontWeight: s.bold ? 600 : undefined,
    opacity: s.dim ? 0.65 : undefined,
    fontStyle: s.italic ? "italic" : undefined,
    textDecoration: s.underline ? "underline" : undefined,
  };
}

/**
 * Une sortie de terminal, avec ses couleurs.
 *
 * Le panneau affichait les séquences telles quelles — l'octet `ESC` se dessine
 * en carré, et une ligne devenait illisible pour de la couleur qu'on ne
 * montrait pas. Maintenant on la montre.
 *
 * L'analyse est refaite quand les lignes changent, et seulement là : le panneau
 * relit la sortie à intervalle régulier, et redécouper quatre cents lignes à
 * chaque battement pour un résultat identique serait du travail pur perdu.
 *
 * Un tronçon sans style rend quand même un `<span>`. C'est voulu : on ne coupe
 * pas une ligne en deux formes différentes selon qu'elle est colorée ou non, et
 * la sélection à la souris traverse les tronçons sans s'en apercevoir.
 */
/**
 * Les adresses d'un tronçon, rendues cliquables.
 *
 * **Un `<a>`, pas un bouton.** C'est du texte avant d'être une commande : on le
 * sélectionne, on le copie, on le relit. Un bouton aurait cassé la sélection à
 * la souris qui traverse tout le déroulé, et c'est le geste le plus courant
 * ici — bien plus courant que le clic.
 *
 * Le style ANSI de la ligne est conservé : une adresse imprimée en vert reste
 * verte. On ajoute le soulignement et rien d'autre — recolorer serait effacer
 * ce que le programme a dit pour y mettre notre propre convention.
 */
function withLinks(
  text: string,
  open: (url: string) => void,
  rest: (text: string, key: string) => ReactNode
): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  // `matchAll` plutôt qu'une boucle sur `exec` : `LINK` est global et partagé,
  // son `lastIndex` survivrait d'un appel à l'autre et sauterait une ligne sur
  // deux — le genre de panne qui ne se voit qu'avec deux liens à l'écran.
  for (const m of text.matchAll(LINK)) {
    const url = m[0];
    if (m.index > at) out.push(rest(text.slice(at, m.index), `t${at}`));
    out.push(
      <a
        key={m.index}
        {...cn("link")}
        href={url}
        onClick={(e) => {
          e.preventDefault();
          open(url);
        }}
      >
        {url}
      </a>
    );
    at = m.index + url.length;
  }
  // Rien trouvé : on rend la chaîne telle quelle plutôt qu'un tableau d'un
  // élément. Le cas courant, et il ne doit rien coûter.
  if (at === 0) return [rest(text, "t0")];
  if (at < text.length) out.push(rest(text.slice(at), `t${at}`));
  return out;
}

/**
 * Le sens qu'on ajoute nous-mêmes, faute que l'outil en ait mis.
 *
 * **Seulement sur un tronçon que le programme n'a pas coloré.** La règle est
 * celle des liens juste au-dessus, et elle vaut pour la même raison : recolorer
 * ce qui l'a déjà été serait effacer ce que le programme a dit pour y mettre
 * notre convention. Quand il parle, on se tait.
 *
 * En pratique il ne parle presque jamais — on lui demande `NO_COLOR` — donc
 * c'est presque toujours nous. Mais le jour où un outil passe outre, c'est lui
 * qui a raison sur sa propre sortie.
 */
function withMarks(text: string, key: string): ReactNode {
  const pieces = highlight(text);
  if (pieces.length === 1 && !pieces[0].mark) return text;
  return (
    <span key={key}>
      {pieces.map((p, i) =>
        p.mark ? (
          <span key={i} {...cn("mark", { [p.mark]: true })}>
            {p.text}
          </span>
        ) : (
          p.text
        )
      )}
    </span>
  );
}

export default function Ansi({
  lines,
  projectId,
}: {
  lines: string[];
  /**
   * Sans lui, on affiche le texte et on n'ouvre rien.
   *
   * Où ouvrir est un réglage **de projet** : sans projet, pas de réponse, et un
   * lien qui mène ailleurs que là où on l'a décidé est pire qu'un lien absent.
   */
  projectId?: string;
}) {
  const parsed = useMemo(() => lines.map(parseAnsi), [lines]);

  return (
    <>
      {parsed.map((spans, i) => (
        <div key={i}>
          {/* Une ligne vide doit occuper sa hauteur : sans rien dedans, elle
              s'écrase et le déroulé perd son rythme. */}
          {spans.length === 0
            ? " "
            : spans.map((s, j) => {
                // Coloré par le programme : on ne touche à rien. Sinon on
                // apporte le sens qu'il n'a pas donné.
                const plain = (t: string, k: string) =>
                  s.fg ? t : withMarks(t, k);
                return (
                  <span key={j} style={styleOf(s)}>
                    {projectId
                      ? withLinks(
                          s.text,
                          (url) => void openUrl(projectId, url),
                          plain
                        )
                      : plain(s.text, "t0")}
                  </span>
                );
              })}
        </div>
      ))}
    </>
  );
}
