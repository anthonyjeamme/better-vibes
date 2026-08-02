import { Check, ChevronDown } from "lucide-react";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import styles from "./Select.module.scss";

const cn = getClassName(styles);

export interface Choice {
  value: string;
  name: string;
  description?: string;
}

/**
 * Choisir une valeur dans une liste.
 *
 * **Pas un `<select>`.** Le natif est le seul élément de formulaire que le
 * système dessine lui-même : il ignore le thème, sa liste s'ouvre avec les
 * couleurs de l'OS, et rien n'est réglable. Un écran sombre entier avec une
 * liste blanche qui surgit au milieu, c'est la seule chose qui trahisse qu'on
 * n'est pas dans une application native.
 *
 * On réutilise donc le menu de la maison — celui du clic droit — qui sait déjà
 * se placer au curseur, ne jamais sortir de l'écran, se fermer à l'échappement
 * et se rendre dans un portail. Il n'ouvrait que sur le clic droit ; c'est le
 * même menu, sur un clic gauche.
 */
export default function Select({
  value,
  options,
  onPick,
  title,
  className,
}: {
  value: string;
  options: Choice[];
  onPick: (value: string) => void;
  title?: string;
  className?: string;
}) {
  const items: ContextMenuItem[] = options.map((o) => ({
    label: o.name,
    // La coche marque l'actuel plutôt qu'un fond coloré : dans une liste de
    // dix modèles, on cherche « lequel est pris », pas « lequel est joli ».
    icon:
      o.value === value ? (
        <Check size={12} strokeWidth={2.5} />
      ) : (
        <span {...cn("blank")} />
      ),
    onSelect: () => onPick(o.value),
  }));

  const { open, portal } = useContextMenu(items, { anchor: true });
  const current = options.find((o) => o.value === value);

  return (
    <>
      <button
        {...cn("Select").merge(className)}
        title={title}
        onClick={open}
        // Le clic droit ouvre la même chose : deux gestes, une réponse.
        onContextMenu={open}
      >
        <span {...cn("label")}>{current?.name ?? value}</span>
        <ChevronDown size={11} strokeWidth={2} {...cn("caret")} />
      </button>
      {portal}
    </>
  );
}
