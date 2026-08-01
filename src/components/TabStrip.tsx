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
import { Pencil, X } from "lucide-react";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import styles from "./TabStrip.module.scss";

const cn = getClassName(styles);

export interface TabItem {
  id: string;
  label: string;
  /** Ce qu'on pose avant le libellé — une pastille de couleur, par exemple. */
  lead?: ReactNode;
  /** Ce qu'on pose après, avant la croix. */
  trail?: ReactNode;
  title?: string;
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
  /** Ce que l'appelant ajoute : dupliquer, mettre en favori… */
  extra?: ContextMenuItem[];
  onCloseOthers?: () => void;
  onCloseRight?: () => void;
}) {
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
   * Le menu de l'onglet, dans l'ordre où on y pense.
   *
   * Nommer d'abord — c'est le geste qu'on vient chercher ici. Ce que l'appelant
   * ajoute ensuite, parce que c'est propre à ce qu'il montre. Et fermer en
   * dernier, derrière un séparateur : ce sont les seules entrées irréversibles
   * de la liste, elles ne doivent pas se trouver sous le curseur par hasard.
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
            label: "Close",
            icon: <X size={12} strokeWidth={1.75} />,
            onSelect: onClose,
          },
          ...(onCloseOthers
            ? [{ label: "Close others", onSelect: onCloseOthers }]
            : []),
          ...(onCloseRight
            ? [{ label: "Close tabs to the right", onSelect: onCloseRight }]
            : []),
        ] as ContextMenuItem[])
      : []),
  ];

  // Le gestionnaire est posé sur l'onglet lui-même, sans élément intercalé :
  // `@dnd-kit` borne le glissement au rectangle du parent, et un parent en
  // `display: contents` n'en a pas.
  const { open: openMenu, portal } = useContextMenu(menu);

  // Le champ remplace le libellé sur place, à la largeur de l'onglet : la
  // rangée ne se réorganise pas sous les doigts au moment où on écrit.
  //
  // **Après les hooks, jamais avant.** Un retour anticipé placé plus haut
  // sautait `useContextMenu` le temps du renommage : l'ordre des hooks changeait
  // d'un rendu à l'autre, ce qu'aucun compilateur ne signale ici.
  if (editing) {
    return (
      <div ref={setNodeRef} {...cn("tab", { on })}>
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
      {...cn("tab", { on, dragging: isDragging })}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      title={item.title}
      onContextMenu={openMenu}
      // Clic molette : ferme l'onglet. Le réflexe est universel et il coûte
      // moins qu'une croix à viser.
      onAuxClick={(e) => {
        if (e.button === 1 && closable) {
          e.preventDefault();
          onClose();
        }
      }}
      {...attributes}
      {...listeners}
    >
      {/* Ce qui précède le libellé ne doit pas déclencher un glissement : on
          y clique pour autre chose. */}
      {item.lead && (
        <span {...cn("slotLead")} onPointerDown={(e) => e.stopPropagation()}>
          {item.lead}
        </span>
      )}

      {/* Double-clic pour nommer : le geste de tous les gestionnaires de
          fichiers, donc rien à apprendre. */}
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

      {item.trail && (
        <span {...cn("slotTrail")} onPointerDown={(e) => e.stopPropagation()}>
          {item.trail}
        </span>
      )}

      {closable && (
        <button
          {...cn("close")}
          aria-label="Close tab"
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
 * Une rangée d'onglets, partout la même.
 *
 * Le navigateur et les conversations en partagent l'implémentation : glisser
 * pour réordonner, clic molette pour fermer, croix au survol. Deux rangées
 * d'onglets qui se comporteraient différemment dans la même application
 * seraient un piège — on n'apprend un geste qu'une fois.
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
}: {
  items: TabItem[];
  active: string;
  closable?: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (id: string, to: number) => void;
  /** Absent = pas de renommage : le double-clic ne fait alors rien. */
  onRename?: (id: string, label: string) => void;
  /**
   * Ce que l'appelant ajoute au menu d'un onglet.
   *
   * La rangée sait fermer et renommer — ça vaut partout. Elle ne sait pas
   * dupliquer une page ni la mettre en favori : ça ne veut rien dire pour une
   * conversation. D'où ce point d'extension plutôt qu'un menu qui saurait tout
   * de tout le monde.
   */
  menuOf?: (id: string) => ContextMenuItem[];
  /** Double-clic dans le vide de la rangée : le réflexe de tout navigateur. */
  onCreate?: () => void;
  /** Les actions du bout de rangée : nouvel onglet, scinder… */
  children?: ReactNode;
  className?: string;
}) {
  // Un seuil de déplacement, sinon un simple clic devient un glissement et
  // l'onglet ne se sélectionne plus.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  );

  const onDragEnd = (e: DragEndEvent) => {
    const { active: a, over } = e;
    if (!over || a.id === over.id) return;
    const to = items.findIndex((t) => t.id === over.id);
    if (to >= 0) onReorder(String(a.id), to);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      // Horizontal, et **jamais hors du conteneur** : un onglet qu'on traîne
      // au-delà de la rangée se dessine par-dessus le reste de l'écran.
      modifiers={[restrictToHorizontalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      <div {...cn("TabStrip").merge(className)}>
        {/* Les onglets défilent, les actions non : elles restent atteignables
            même avec quinze onglets ouverts. */}
        <div
          {...cn("list")}
          // Seulement dans le vide : un double-clic **sur** un onglet renomme
          // ou sélectionne, il ne doit pas en créer un de plus.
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
                // Proposées seulement quand elles ont quelque chose à fermer :
                // une entrée grisée occupe la même place et ne dit rien de
                // plus que son absence.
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
    </DndContext>
  );
}
