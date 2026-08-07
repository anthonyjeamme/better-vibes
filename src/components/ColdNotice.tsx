import { useEffect, useState } from "react";
import { Snowflake } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import type { Usage } from "../store/acpStream";
import styles from "./ColdNotice.module.scss";

const cn = getClassName(styles);

/** Le cache tient une heure, et chaque appel la relance. */
const TTL = 60 * 60 * 1000;

/** En dessous, la réécriture ne coûte pas assez pour qu'on en parle. */
const HEAVY = 200_000;

/**
 * « Ce fil a refroidi, et il est lourd. »
 *
 * Le compactage automatique couvre les pauses **pendant que l'application
 * travaille**. Il ne peut rien pour la nuit, l'extinction brutale, le collègue
 * qui ne ferme jamais rien : aucun minuteur ne tourne quand le programme est
 * mort. Or c'est là que se trouvait la moitié des 17,3 millions de jetons
 * réécrits sur la semaine mesurée.
 *
 * Le seul déclencheur qui ne peut pas être raté, c'est **la reprise** — et elle
 * a une propriété qui rend le choix gratuit : le prochain message paiera la
 * réécriture complète de toute façon. Compacter d'abord coûte la même chose
 * pour ce tour-là, et laisse le fil léger pour tous les suivants.
 *
 * **On ne le fait pas à ta place.** Un fil froid est souvent celui d'hier,
 * celui qu'on rouvre justement pour retrouver un détail — et un résumé, ça
 * oublie. On dit le chiffre, on propose, on n'agit pas : le seul cas où
 * l'arbitrage vaut la peine d'être posé est celui où les deux options se
 * défendent.
 */
export default function ColdNotice({
  usage,
  onCompact,
}: {
  usage: Usage;
  /** Absent quand le compactage n'est pas possible : alors on ne dit rien. */
  onCompact?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());

  /**
   * Le compteur vit ici et pas dans le fil.
   *
   * Un composant par bandeau, c'est un rendu par minute pour trois lignes de
   * texte. Le même crochet posé dans la conversation redessinerait tout le
   * transcript — des milliers de nœuds — pour vérifier une soustraction.
   */
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const t = useT();
  const { used = 0, at } = usage;
  if (!onCompact || !at || used < HEAVY || now - at < TTL) return null;

  return (
    <div {...cn("ColdNotice")}>
      <Snowflake {...cn("flake")} size={12} strokeWidth={1.75} />
      <span {...cn("text")}>
        {t("cold.notice", { n: used.toLocaleString(locale()) })}
      </span>
      <button {...cn("act")} onClick={onCompact}>
        {t("cold.compact")}
      </button>
    </div>
  );
}
