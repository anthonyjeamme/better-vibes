import { Columns3, HardHat, LayoutGrid, Workflow } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { setConvView, useConvView, type ConvView } from "../store/convView";
import { useProcesses, waitingOf } from "../store/process";
import styles from "./ViewSwitch.module.scss";

const cn = getClassName(styles);

/**
 * Colonnes, grille, chantiers ou process — un état, pas un verbe.
 *
 * Les parts d'un même cadre, comme la bascule clair/sombre du menu : l'une
 * d'elles est toujours vraie, et la remplir dit laquelle sans un mot. Collée
 * au compte, côté droit de la barre : c'est un réglage de la fenêtre qu'on
 * regarde, rangé avec les autres.
 *
 * Le chiffre sur les process : les tâches qui attendent l'humain. Celles que
 * l'assistant ou un agent a lancées n'ont pas d'onglet pour le dire.
 */
export default function ViewSwitch({ projectId }: { projectId: string }) {
  const t = useT();
  const view = useConvView();
  const waiting = waitingOf(useProcesses(projectId)).length;
  const opts: { v: ConvView; icon: typeof Columns3; label: string }[] = [
    { v: "columns", icon: Columns3, label: t("grid.columns") },
    { v: "grid", icon: LayoutGrid, label: t("grid.grid") },
    { v: "work", icon: HardHat, label: t("chantier.title") },
    {
      v: "process",
      icon: Workflow,
      label: waiting ? t("process.titleWaiting", { count: waiting }) : t("process.title"),
    },
  ];
  return (
    <div {...cn("ViewSwitch")} role="radiogroup" aria-label={t("grid.switch")}>
      {opts.map(({ v, icon: Icon, label }) => (
        <button
          key={v}
          role="radio"
          aria-checked={view === v}
          title={label}
          aria-label={label}
          {...cn("opt", { on: view === v })}
          onClick={() => setConvView(v)}
        >
          <Icon size={13} strokeWidth={1.75} />
          {v === "process" && waiting > 0 && <b {...cn("count")}>{waiting}</b>}
        </button>
      ))}
    </div>
  );
}
