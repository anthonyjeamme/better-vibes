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
 * Choosing a value from a list.
 *
 * **Not a `<select>`.** The native one is the only form element the system
 * draws itself: it ignores the theme, its list opens in the OS's colours, and
 * nothing is adjustable. A whole dark screen with a white list popping up in
 * the middle is the one thing that gives away that you aren't in a native
 * application.
 *
 * So we reuse the house menu — the right-click one — which already knows how to
 * place itself at the cursor, never leave the screen, close on escape and
 * render into a portal. It only opened on right-click; this is the same menu,
 * on a left-click.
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
    // The tick marks the current one rather than a coloured background: in a
    // list of ten models, you're looking for “which is taken”, not “which is
    // pretty”.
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
        // Right-click opens the same thing: two gestures, one answer.
        onContextMenu={open}
      >
        <span {...cn("label")}>{current?.name ?? value}</span>
        <ChevronDown size={11} strokeWidth={2} {...cn("caret")} />
      </button>
      {portal}
    </>
  );
}
