import {
  Ban,
  CircleCheck,
  CircleStop,
  Clock,
  Glasses,
  ListChecks,
  LoaderCircle,
  MessageCircleQuestion,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import type { TaskState } from "../tasks";
import styles from "./TaskStateIcon.module.scss";

const cn = getClassName(styles);

/**
 * L'état d'une tâche, en une forme — **une par état, sans exception**.
 *
 * Partagé par la carte et par la ligne du panneau, pour la même raison que le
 * menu (`taskMenu`) : deux vocabulaires tenus en parallèle divergent, et ils
 * divergent en silence. Ils avaient d'ailleurs déjà divergé, chacun avec ses
 * propres confusions — le panneau rangeait `cadrage`, `a_valider` et `en_cours`
 * sous le même point ambre pulsant, la carte donnait la même horloge à
 * `cadrage` et à `en_attente`, et le même triangle à `a_valider` et à
 * `echouee`.
 *
 * **La couleur et la forme ne répondent pas à la même question.** La couleur
 * dit « est-ce que ça me réclame quelque chose » — ambre pour les trois états
 * qui attendent l'humain, et rien d'appuyé pour le reste. La forme dit « quoi »
 * : une question à trancher, une intention à valider, un rendu à vérifier. Une
 * couleur seule obligeait à ouvrir la tâche pour savoir laquelle des trois.
 *
 * **Un seul état bouge tout seul**, et c'est celui-là qu'on doit reconnaître
 * sans lire : `en_cours` tourne, parce qu'un agent y travaille pendant qu'on
 * regarde. Les autres sont immobiles — y compris `en_attente`, qui ne fait rien
 * du tout et n'a aucune raison d'attirer l'œil.
 *
 * Le pulse de `StatusDot` n'est pas touché : il appartient à tout ce qui a un
 * cycle de vie dans l'application — les services, d'abord — et « lancé mais pas
 * encore prêt » n'est pas « quelqu'un travaille ».
 */
export default function TaskStateIcon({
  state,
  size = 13,
}: {
  state: TaskState;
  size?: number;
}) {
  const p = { size, strokeWidth: 1.75 };
  switch (state) {
    // Il tourne. La seule animation de la liste, et elle ne coûte sa place qu'à
    // ce qui la mérite.
    case "en_cours":
      return <LoaderCircle {...p} {...cn("spin")} />;
    // Il a lu, il n'a rien écrit, il rend ce qu'il a compris. Les mêmes
    // lunettes que le bloc de cadrage dans la fiche.
    case "cadrage":
      return <Glasses {...p} />;
    // Un rendu et des vérifications à cocher.
    case "a_valider":
      return <ListChecks {...p} />;
    // Une question posée, pas une panne — d'où le point d'interrogation là où
    // l'échec porte un triangle.
    case "bloquee":
      return <MessageCircleQuestion {...p} />;
    case "terminee":
      return <CircleCheck {...p} />;
    case "echouee":
      return <TriangleAlert {...p} />;
    // Retirée avant d'avoir rien fait : un refus, sans alarme.
    case "annulee":
      return <Ban {...p} />;
    // Arrêtée en route. Pas le triangle de l'échec : l'agent n'a pas buté,
    // quelqu'un l'a coupé — mais il reste à voir ce qu'il a laissé.
    case "interrompue":
      return <CircleStop {...p} />;
    // `en_attente` : rien ne s'y passe, et l'horloge est maintenant à elle
    // seule.
    default:
      return <Clock {...p} />;
  }
}
