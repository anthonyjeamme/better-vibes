import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  restrictToHorizontalAxis,
  restrictToParentElement,
} from "@dnd-kit/modifiers";
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Pencil, Snowflake, X } from "lucide-react";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./TabStrip.module.scss";

const cn = getClassName(styles);

export interface TabItem {
  id: string;
  label: string;
  /** What we put before the label — a colour dot, for instance. */
  lead?: ReactNode;
  /** What we put after, before the cross. */
  trail?: ReactNode;
  title?: string;
  /**
   * Le fil a refroidi : un flocon après le libellé, et les deux en bleu clair.
   *
   * **Dessiné ici plutôt que passé en `trail`.** L'appelant tient déjà le
   * drapeau — c'est lui qui sait ce qu'est une heure de silence — mais la
   * teinte doit prendre le libellé *et* l'icône, et le libellé appartient à la
   * rangée. Deux endroits pour un seul état, c'est celui des deux qu'on
   * oublierait de changer. Une rangée qui n'a pas de température ne pose
   * simplement pas le drapeau.
   */
  cold?: boolean;
  /**
   * C'est à l'humain, sur un onglet qu'il ne regarde pas : un point après le
   * libellé. Vert quand le tour est fini, ambre quand l'agent est bloqué sur
   * une réponse. Comme `cold` : l'appelant décide, la rangée dessine.
   */
  attention?: "done" | "needs";
}

/**
 * L'onglet qu'on porte, pendant qu'on le déplace.
 *
 * **Une copie, dessinée ailleurs.** La rangée est en `overflow: hidden` — il le
 * faut, quinze onglets doivent défiler et non déborder — et un onglet tiré
 * hors d'elle était donc découpé net au bord du cadre. On voyait une chose
 * disparaître, pas une chose qu'on déplace.
 *
 * `DragOverlay` la dessine dans un calque au niveau du document, que rien ne
 * découpe. L'original reste en place, en creux, pour dire d'où ça vient.
 *
 * Arrondi **sur les quatre coins**, et une ombre : posé sur la rangée, un
 * onglet n'est arrondi qu'en haut parce qu'il est solidaire de ce qu'il y a
 * dessous. Soulevé, il ne l'est plus — c'est un objet dans la main, et il doit
 * en avoir la forme.
 */
export function TabGhost({ item }: { item: TabItem }) {
  return (
    <div {...cn("tab", "ghost", { cold: item.cold })}>
      {item.lead && <span {...cn("slotLead")}>{item.lead}</span>}
      <span {...cn("pick")}>{item.label}</span>
      {item.cold && <Snowflake {...cn("flake")} size={12} strokeWidth={1.75} />}
    </div>
  );
}

function Tab({
  item,
  on,
  closable,
  onSelect,
  onClose,
  onRename,
  extra = [],
  onCloseOthers,
  onCloseRight,
}: {
  item: TabItem;
  on: boolean;
  closable: boolean;
  onSelect: () => void;
  onClose: () => void;
  onRename?: (label: string) => void;
  /** What the caller adds: duplicate, bookmark… */
  extra?: ContextMenuItem[];
  onCloseOthers?: () => void;
  onCloseRight?: () => void;
}) {
  const t = useT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: item.id });

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) field.current?.select();
  }, [editing]);

  const commit = () => {
    if (!editing) return;
    setEditing(false);
    onRename?.(draft);
  };

  const rename = () => {
    setDraft(item.label);
    setEditing(true);
  };

  /**
   * The tab's menu, in the order you think of it.
   *
   * Naming first — it's the gesture you come here for. What the caller adds
   * next, because it is specific to what it shows. And closing last, behind a
   * separator: those are the only irreversible entries in the list, they must
   * not end up under the cursor by accident.
   */
  const menu: ContextMenuItem[] = [
    ...(onRename
      ? [
          {
            label: "Rename",
            icon: <Pencil size={12} strokeWidth={1.75} />,
            onSelect: rename,
          },
        ]
      : []),
    ...extra,
    ...(closable
      ? ([
          "separator",
          {
            label: t("common.close"),
            icon: <X size={12} strokeWidth={1.75} />,
            onSelect: onClose,
          },
          ...(onCloseOthers
            ? [{ label: t("app.closeOthers"), onSelect: onCloseOthers }]
            : []),
          ...(onCloseRight
            ? [{ label: t("app.closeRight"), onSelect: onCloseRight }]
            : []),
        ] as ContextMenuItem[])
      : []),
  ];

  // The handler is put on the tab itself, with no element in between:
  // `@dnd-kit` bounds the drag to the parent's rectangle, and a parent in
  // `display: contents` has none.
  const { open: openMenu, portal } = useContextMenu(menu);

  // The field replaces the label in place, at the tab's width: the row doesn't
  // reorganise under your fingers as you type.
  //
  // **After the hooks, never before.** An early return placed higher up skipped
  // `useContextMenu` while renaming: the order of hooks changed from one render
  // to the next, which no compiler flags here.
  if (editing) {
    return (
      <div ref={setNodeRef} {...cn("tab", { on, cold: item.cold })}>
        <input
          {...cn("rename")}
          ref={field}
          value={draft}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setEditing(false);
          }}
        />
      </div>
    );
  }

  return (
    <div
      ref={setNodeRef}
      {...cn("tab", { on, cold: item.cold, dragging: isDragging })}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      title={item.title}
      onContextMenu={openMenu}
      // Middle click: closes the tab. The reflex is universal and it costs less
      // than aiming at a cross.
      onAuxClick={(e) => {
        if (e.button === 1 && closable) {
          e.preventDefault();
          onClose();
        }
      }}
      {...attributes}
      {...listeners}
    >
      {/* What precedes the label must not start a drag: you click it for
          something else. */}
      {item.lead && (
        <span {...cn("slotLead")} onPointerDown={(e) => e.stopPropagation()}>
          {item.lead}
        </span>
      )}

      {/* Double-click to name: the gesture of every file manager, so nothing to
          learn. */}
      <button
        {...cn("pick")}
        onClick={onSelect}
        onDoubleClick={
          onRename
            ? (e) => {
                e.stopPropagation();
                rename();
              }
            : undefined
        }
      >
        {item.label}
      </button>

      {/* Après le libellé, avant la croix. Devant, il aurait fallu le mettre en
          concurrence avec la pastille de couleur — qui, elle, se clique ; et un
          fil froid n'appelle aucun geste ici, il annonce un prix. */}
      {item.cold && <Snowflake {...cn("flake")} size={12} strokeWidth={1.75} />}

      {item.attention && (
        <span
          {...cn("attention", { [item.attention]: true })}
          aria-label={t(`app.attention_${item.attention}`)}
          title={t(`app.attention_${item.attention}`)}
        />
      )}

      {item.trail && (
        <span {...cn("slotTrail")} onPointerDown={(e) => e.stopPropagation()}>
          {item.trail}
        </span>
      )}

      {closable && (
        <button
          {...cn("close")}
          aria-label={t("app.closeTab")}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <X size={11} strokeWidth={2.25} />
        </button>
      )}
      {portal}
    </div>
  );
}

/**
 * A row of tabs, the same everywhere.
 *
 * The browser and the conversations share its implementation: drag to reorder,
 * middle click to close, cross on hover. Two rows of tabs behaving differently
 * in the same application would be a trap — you only learn a gesture once.
 */
export default function TabStrip({
  items,
  active,
  closable = true,
  onSelect,
  onClose,
  onReorder,
  onRename,
  menuOf,
  onCreate,
  children,
  className,
  shared = false,
}: {
  items: TabItem[];
  active: string;
  closable?: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (id: string, to: number) => void;
  /** Absent = no renaming: the double-click then does nothing. */
  onRename?: (id: string, label: string) => void;
  /**
   * What the caller adds to a tab's menu.
   *
   * The row knows how to close and rename — that holds everywhere. It doesn't
   * know how to duplicate a page or bookmark it: that means nothing for a
   * conversation. Hence this extension point rather than a menu that would know
   * everything about everyone.
   */
  menuOf?: (id: string) => ContextMenuItem[];
  /** Double-click in the row's empty space: every browser's reflex. */
  onCreate?: () => void;
  /** The end-of-row actions: new tab, split… */
  children?: ReactNode;
  className?: string;
  /**
   * Le glisser est tenu **au-dessus**, par l'appelant.
   *
   * Une rangée seule enferme ses onglets : son contexte s'arrête à elle, et
   * `restrictToParentElement` interdit même d'en sortir — c'est ce qu'on veut
   * pour le navigateur ou la barre du bas, où il n'existe qu'une rangée.
   *
   * Trois cadres côte à côte, c'est l'inverse : déplacer un onglet de l'un vers
   * l'autre demande **un seul** contexte qui les voit tous. Il ne peut donc pas
   * vivre ici, et la rangée se contente alors de déclarer ses onglets triables.
   */
  shared?: boolean;
}) {
  // A movement threshold, or a simple click becomes a drag and the tab no
  // longer selects.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  );

  // Une rangée qui défile garde l'onglet affiché sous les yeux : ouvert ou
  // choisi au clavier, il pouvait se trouver hors du cadre.
  const list = useRef<HTMLDivElement>(null);
  const at = items.findIndex((t) => t.id === active);
  useEffect(() => {
    // La rangée seule : `scrollIntoView` ferait aussi défiler ce qui la contient.
    const row = list.current;
    const tab = row?.children[at];
    if (!row || !tab) return;
    const r = row.getBoundingClientRect();
    const b = tab.getBoundingClientRect();
    if (b.left < r.left) row.scrollLeft -= r.left - b.left;
    else if (b.right > r.right) row.scrollLeft += b.right - r.right;
  }, [at, items.length]);

  const onDragEnd = (e: DragEndEvent) => {
    const { active: a, over } = e;
    if (!over || a.id === over.id) return;
    const to = items.findIndex((t) => t.id === over.id);
    if (to >= 0) onReorder(String(a.id), to);
  };

  const row = (
      <div {...cn("TabStrip").merge(className)}>
        {/* The tabs scroll, the actions don't: they stay reachable even with
            fifteen tabs open. */}
        <div
          {...cn("list")}
          ref={list}
          // La molette ordinaire est verticale, la rangée ne l'est pas.
          onWheel={(e) => {
            if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
          }}
          // Only in the empty space: a double-click **on** a tab renames or
          // selects, it must not create one more.
          onDoubleClick={(e) => {
            if (onCreate && e.target === e.currentTarget) onCreate();
          }}
        >
          <SortableContext
            items={items.map((t) => t.id)}
            strategy={horizontalListSortingStrategy}
          >
            {items.map((t, n) => (
              <Tab
                key={t.id}
                item={t}
                on={t.id === active}
                closable={closable}
                onSelect={() => onSelect(t.id)}
                onClose={() => onClose(t.id)}
                onRename={
                  onRename ? (label) => onRename(t.id, label) : undefined
                }
                extra={menuOf?.(t.id)}
                // Offered only when they have something to close: a greyed-out
                // entry takes the same room and says nothing more than its
                // absence.
                onCloseOthers={
                  items.length > 1
                    ? () =>
                        items
                          .filter((o) => o.id !== t.id)
                          .forEach((o) => onClose(o.id))
                    : undefined
                }
                onCloseRight={
                  n < items.length - 1
                    ? () => items.slice(n + 1).forEach((o) => onClose(o.id))
                    : undefined
                }
              />
            ))}
          </SortableContext>
        </div>

        {children && <div {...cn("actions")}>{children}</div>}
      </div>
  );

  if (shared) return row;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      // Horizontal, and **never outside the container**: a tab dragged past the
      // row draws itself over the rest of the screen.
      modifiers={[restrictToHorizontalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      {row}
    </DndContext>
  );
}
