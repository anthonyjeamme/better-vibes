import { useEffect, useState } from "react";
import { Snowflake } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { COLD_TTL, type Usage } from "../store/agentStream";
import styles from "./ColdNotice.module.scss";

const cn = getClassName(styles);

/**
 * **Le même plancher que le panneau, ou presque — et surtout pas le sien.**
 *
 * Il a longtemps valu 200 000, le plancher du compactage automatique. C'était
 * confondre deux questions : « ce fil mérite-t-il qu'on dépense un tour à le
 * résumer tout seul » n'est pas « ce fil va-t-il me coûter quelque chose que je
 * n'ai pas vu venir ». Le panneau LES FILS marquait « froid, 115 k » pendant
 * qu'ici rien ne se disait, et on tapait sans savoir.
 *
 * 50 000, parce que c'est là que la différence devient un fait : reprendre à
 * froid coûte le prix d'écriture là où le cache aurait coûté un dixième, soit
 * environ un dollar de plus au premier message. En dessous c'est de la monnaie,
 * et un bandeau qui parle pour de la monnaie finit par ne plus se lire.
 */
const NOTABLE = 50_000;

/** Le temps qu'un second clic reste attendu, avant que le bouton se désarme. */
const ARMED = 5_000;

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
 *
 * **Et on ne prend pas le champ en otage.** Remplacer la saisie par « continuer
 * à froid » / « repartir de zéro » a été envisagé : ça donne un bouton pour
 * obtenir le défaut, ça cache le brouillon déjà tapé, et ça traite comme une
 * panne ce qui n'en est pas une — un fil froid s'écrit encore, il coûte
 * seulement plus cher. Le prix se dit à côté du champ ; écrire reste le geste
 * qui ne demande rien.
 */
export default function ColdNotice({
  usage,
  busy,
  onCompact,
  onClear,
}: {
  usage: Usage;
  /**
   * Au travail, chaque appel relance l'heure : le fil n'est pas froid, quoi que
   * dise son dernier décompte. La même règle que `isCold` côté flux — sans
   * elle, l'onglet et le bandeau se contrediraient pendant tout un tour.
   */
  busy?: boolean;
  /** Absent quand le compactage n'est pas possible : alors on ne le propose pas. */
  onCompact?: () => void;
  /** Idem : absent, la seconde issue n'est pas offerte. */
  onClear?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  /**
   * Effacer demande deux clics, compacter un seul.
   *
   * Ce n'est pas de la symétrie mal faite : compacter perd du détail et garde
   * le fil, `/clear` vide la transcription **et son fichier**, sans retour. Un
   * bouton posé à trois pixels du champ où l'on tape ne doit pas pouvoir
   * détruire la journée sur une main qui glisse. Il se désarme tout seul :
   * armé, oublié, puis retrouvé demain, il serait redevenu le piège.
   */
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(false), ARMED);
    return () => clearTimeout(id);
  }, [armed]);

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
  if (busy || !at || used < NOTABLE || now - at < COLD_TTL) return null;

  return (
    <div {...cn("ColdNotice")}>
      <Snowflake {...cn("flake")} size={12} strokeWidth={1.75} />
      {/* Le fait, et rien que lui. Ce qu'on peut en faire est écrit sur les
          boutons — une phrase qui proposait déjà de compacter mentait les fois
          où le compactage n'était pas offert. */}
      <span {...cn("text")}>
        {t("cold.notice", { n: used.toLocaleString(locale()) })}
      </span>
      {onCompact && (
        <button {...cn("act")} title={t("cold.compactTip")} onClick={onCompact}>
          {t("cold.compact")}
        </button>
      )}
      {/* Second, et moins appuyé : garder l'acquis est le cas courant, le jeter
          est le cas où l'on sait déjà que le fil a fini son travail. */}
      {onClear && (
        <button
          {...cn("act", { armed })}
          title={t("cold.clearTip")}
          onClick={() => {
            if (!armed) return setArmed(true);
            setArmed(false);
            onClear();
          }}
        >
          {t(armed ? "cold.clearArmed" : "cold.clear")}
        </button>
      )}
    </div>
  );
}
