import { useState } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  restrictToParentElement,
  restrictToVerticalAxis,
} from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Pencil } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import { panels as store, usePanels, type Panel } from "../store/panels";
import styles from "./PanelPicker.module.scss";

const cn = getClassName(styles);

/**
 * Une ligne : ce qu'on coche, et ce qu'on déplace.
 *
 * **Toute la ligne est la poignée**, la case exceptée. Une poignée réservée aux
 * quelques pixels du grip demanderait de viser pour un geste qu'on fait à la
 * volée ; et la case, elle, doit rester cliquable — d'où le `stopPropagation`
 * sur son `pointerdown`, sinon le capteur prend le clic pour le début d'un
 * glissement et la case ne bascule jamais.
 */
function Row({ panel, onToggle }: { panel: Panel; onToggle: () => void }) {
  const t = useT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: panel.id });

  return (
    <div
      ref={setNodeRef}
      {...cn("row", { dragging: isDragging, off: !panel.on })}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
    >
      <GripVertical {...cn("grip")} size={14} strokeWidth={1.75} />
      <input
        type="checkbox"
        checked={panel.on}
        onPointerDown={(e) => e.stopPropagation()}
        onChange={onToggle}
      />
      <span {...cn("label")}>{t(`panels.${panel.id}`)}</span>
    </div>
  );
}

/**
 * Ce que la colonne de droite porte, et dans quel ordre.
 *
 * **Un réglage de disposition, pas une navigation** — d'où sa place, collée aux
 * boutons système, là où vivait la bascule entre l'atelier et les
 * conversations. L'atelier est parti ; ce qu'il avait d'utile — les tâches, les
 * captures — n'a pas disparu avec lui, il est devenu un panneau qu'on coche.
 *
 * **Cocher et ordonner d'un même geste**, parce que c'est une seule question :
 * « qu'est-ce que je veux voir en premier ». Deux surfaces séparées — une liste
 * de cases, un réglage d'ordre ailleurs — obligeraient à traverser deux fois le
 * même écran pour une décision qui se prend d'un coup d'œil.
 *
 * Rien n'est validé : chaque geste est écrit tout de suite, et la colonne bouge
 * derrière la modale. Un bouton « Appliquer » demanderait de fermer pour voir
 * ce qu'on vient de faire, puis de rouvrir pour le corriger.
 */
export default function PanelPicker() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const list = usePanels();

  // Un seuil de mouvement, sinon un clic sur la case devient un glissement.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  );

  const onDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const from = list.findIndex((p) => p.id === active.id);
    const to = list.findIndex((p) => p.id === over.id);
    if (from < 0 || to < 0) return;
    store.set(arrayMove(list, from, to));
  };

  const toggle = (id: string) =>
    store.set(list.map((p) => (p.id === id ? { ...p, on: !p.on } : p)));

  return (
    <>
      <button
        {...cn("open")}
        title={t("panels.title")}
        aria-label={t("panels.title")}
        onClick={() => setOpen(true)}
      >
        <Pencil size={13} strokeWidth={1.75} />
      </button>

      {open && (
        <Modal
          title={t("panels.title")}
          subtitle={t("panels.hint")}
          onClose={() => setOpen(false)}
        >
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragEnd={onDragEnd}
          >
            <SortableContext
              items={list.map((p) => p.id)}
              strategy={verticalListSortingStrategy}
            >
              <div {...cn("list")}>
                {list.map((p) => (
                  <Row key={p.id} panel={p} onToggle={() => toggle(p.id)} />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </Modal>
      )}
    </>
  );
}
