import { Columns3, HardHat, LayoutGrid } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { setConvView, useConvView, type ConvView } from "../store/convView";
import styles from "./ViewSwitch.module.scss";

const cn = getClassName(styles);

/**
 * Colonnes, grille ou chantiers — un état, pas un verbe.
 *
 * Les parts d'un même cadre, comme la bascule clair/sombre du menu : l'une
 * d'elles est toujours vraie, et la remplir dit laquelle sans un mot. Collée
 * au compte, côté droit de la barre : c'est un réglage de la fenêtre qu'on
 * regarde, rangé avec les autres.
 */
export default function ViewSwitch() {
  const t = useT();
  const view = useConvView();
  const opts: { v: ConvView; icon: typeof Columns3; label: string }[] = [
    { v: "columns", icon: Columns3, label: t("grid.columns") },
    { v: "grid", icon: LayoutGrid, label: t("grid.grid") },
    { v: "work", icon: HardHat, label: t("chantier.title") },
  ];
  return (
    <div {...cn("ViewSwitch")} role="radiogroup" aria-label={t("grid.switch")}>
      {opts.map(({ v, icon: Icon, label }) => (
        <button
          key={v}
          role="radio"
          aria-checked={view === v}
          title={label}
          {...cn("opt", { on: view === v })}
          onClick={() => setConvView(v)}
        >
          <Icon size={13} strokeWidth={1.75} />
        </button>
      ))}
    </div>
  );
}
