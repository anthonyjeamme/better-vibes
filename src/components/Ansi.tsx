import { useMemo, type CSSProperties } from "react";
import { parseAnsi, type Span } from "../lib/ansi";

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
export default function Ansi({ lines }: { lines: string[] }) {
  const parsed = useMemo(() => lines.map(parseAnsi), [lines]);

  return (
    <>
      {parsed.map((spans, i) => (
        <div key={i}>
          {/* Une ligne vide doit occuper sa hauteur : sans rien dedans, elle
              s'écrase et le déroulé perd son rythme. */}
          {spans.length === 0
            ? " "
            : spans.map((s, j) => (
                <span key={j} style={styleOf(s)}>
                  {s.text}
                </span>
              ))}
        </div>
      ))}
    </>
  );
}
