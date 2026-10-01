import { Bug, Copy, Maximize2, Play, Sparkles, Trash2, Wrench } from "lucide-react";
import { translate } from "../i18n";
import type { ContextMenuItem } from "./ContextMenu";
import type { Task } from "../tasks";

/**
 * Ce qu'on fait à une tâche **sans ouvrir sa fiche**.
 *
 * Sorti des cartes de l'atelier, où il vivait seul, quand une seconde surface
 * s'est mise à porter des tâches. **Un clic droit ne doit pas donner autre
 * chose selon l'endroit** : deux listes tenues en parallèle divergent, et elles
 * divergent en silence, sur l'entrée qu'on a ajoutée d'un côté un mardi.
 *
 * Les cartes sont parties avec l'atelier ; le menu leur a survécu, et c'est
 * bien ce qu'on voulait — il appartenait déjà aux tâches, pas à la surface.
 *
 * L'ordre se lit de haut en bas comme on décide : d'abord ce qu'on fait de la
 * tâche, puis ce qu'elle est, puis de quoi on parle, puis ce qui ne se rattrape
 * pas.
 *
 * Le domaine n'y est pas : N zones ne tiennent pas dans un menu plat, leur
 * place est la fiche.
 */

/** Le vocabulaire fermé, en un seul endroit. Doit rester aligné avec `NATURES`
 *  côté Rust — celui-là filtre, celui-ci ne fait que proposer. */
const NATURES = ["bug", "feature", "chore"] as const;

/**
 * La nature, en icône seule.
 *
 * Volontairement muette : la carte porte déjà un état, des zones et un titre,
 * et une quatrième chose à **lire** la rendrait illisible. L'icône se reconnaît
 * sans un mot, et le survol donne le nom à qui hésite.
 */
export function NatureIcon({ nature }: { nature: string }) {
  const p = { size: 12, strokeWidth: 1.75 };
  switch (nature) {
    case "bug":
      return <Bug {...p} />;
    case "feature":
      return <Sparkles {...p} />;
    case "chore":
      return <Wrench {...p} />;
    default:
      return null;
  }
}

export function taskMenu({
  task,
  busy,
  live = false,
  onOpen,
  onRun,
  onNature,
  onDelete,
}: {
  task: Task;
  /** Une tâche tourne déjà : on n'en propose pas une seconde. */
  busy: boolean;
  /** Un agent la tient déjà — en cadrage, elle est encore `en_attente`. */
  live?: boolean;
  onOpen: () => void;
  onRun: () => void;
  /** Corriger la nature : l'agent devine, l'humain tranche. */
  onNature: (nature: string) => void;
  /** Retirer la tâche. Absent = pas proposé (une tâche qui tourne). */
  onDelete?: () => void;
}): ContextMenuItem[] {
  return [
    // **Absent hors de `en_attente`, éteint si autre chose tourne.** Les deux
    // refus ne disent pas la même chose : une tâche déjà lancée ou déjà close
    // n'a pas à se lancer — l'entrée n'existe pas —, alors qu'une tâche prête
    // dont le tour est pris se lancera dans un instant, et une entrée grisée le
    // dit là où son absence ferait croire à une tâche mal formée.
    ...(task.state === "en_attente" && !live
      ? ([
          {
            label: translate("taskCard.run"),
            icon: <Play size={12} strokeWidth={1.75} />,
            disabled: busy,
            onSelect: onRun,
          },
        ] as ContextMenuItem[])
      : []),
    // Le clic gauche le fait déjà. On le propose quand même : **un menu qui
    // n'offre pas une chose se lit comme s'il ne pouvait pas la faire**, et
    // c'est de loin ce qu'on vient chercher le plus souvent.
    {
      label: translate("taskCard.open"),
      icon: <Maximize2 size={12} strokeWidth={1.75} />,
      onSelect: onOpen,
    },
    "separator" as const,
    // Recocher la nature déjà posée la retire : c'est le seul retour vers
    // « non classé » sans inventer une entrée « aucune ».
    ...NATURES.map((n) => ({
      // La nature elle-même reste dans le vocabulaire du code — `bug` est `bug`
      // dans les deux langues, et c'est le mot que porte le fichier.
      label: translate(task.nature === n ? "taskCard.notNature" : "taskCard.markAs", {
        nature: n,
      }),
      icon: <NatureIcon nature={n} />,
      onSelect: () => onNature(task.nature === n ? "" : n),
    })),
    "separator" as const,
    {
      label: translate("taskCard.copyId"),
      icon: <Copy size={12} strokeWidth={1.75} />,
      // C'est avec cet identifiant qu'on pointe un agent sur une tâche.
      onSelect: () => void navigator.clipboard.writeText(task.id).catch(() => {}),
    },
    ...(onDelete
      ? ([
          "separator",
          {
            label: translate("common.delete"),
            icon: <Trash2 size={12} strokeWidth={1.75} />,
            danger: true,
            onSelect: onDelete,
          },
        ] as ContextMenuItem[])
      : []),
  ];
}
