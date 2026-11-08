import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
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
import { Link2, Plus, RefreshCw, SquarePen, Trash2 } from "lucide-react";
import getClassName from "../lib/classname";
import { openUrl } from "../lib/browser";
import { useT } from "../i18n";
import { useContextMenu } from "./ContextMenu";
import styles from "./Links.module.scss";

const cn = getClassName(styles);

/** Miroir de `links.rs`. */
interface Link {
  id: string;
  name: string;
  url: string;
}

/**
 * Les adresses qu'on rouvre tout le temps — la console Supabase, le tableau de
 * bord du fournisseur. Un nom, une adresse, un clic.
 *
 * **Le clic ouvre là où le projet ouvre ses liens** (`openUrl`) : l'aperçu ou
 * le navigateur du système, selon le réglage. Ce panneau ne décide pas à la
 * place de ce réglage.
 */
export default function Links({ projectId }: { projectId: string }) {
  const t = useT();
  const [list, setList] = useState<Link[]>([]);
  /** La ligne en cours d'édition, `"new"` pour un ajout. Vide = aucune. */
  const [editing, setEditing] = useState("");

  const reload = useCallback(() => {
    void invoke<Link[]>("links_list", { projectId })
      .then(setList)
      .catch(() => setList([]));
  }, [projectId]);

  useEffect(reload, [reload]);

  const write = (id: string, name: string, url: string) => {
    setEditing("");
    if (!url.trim()) return;
    void invoke<Link[]>("link_write", { projectId, id, name, url })
      .then(setList)
      .catch(reload);
  };

  const remove = (id: string) =>
    void invoke<Link[]>("link_remove", { projectId, id })
      .then(setList)
      .catch(reload);

  // Un seuil de mouvement, sinon chaque clic qui ouvre un lien devient un
  // glissement.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  );

  // L'ordre change à l'écran tout de suite, le fichier suit : attendre
  // l'écriture ferait revenir la ligne à sa place le temps d'un aller-retour.
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = list.findIndex((l) => l.id === active.id);
    const to = list.findIndex((l) => l.id === over.id);
    if (from < 0 || to < 0) return;
    const next = arrayMove(list, from, to);
    setList(next);
    void invoke<Link[]>("links_reorder", { projectId, ids: next.map((l) => l.id) })
      .then(setList)
      .catch(reload);
  };

  return (
    <div {...cn(":panel", "Links")}>
      <div {...cn(":panel-title", "head")}>
        <Link2 size={12} strokeWidth={1.75} />
        {t("links.title")}
        <button
          {...cn("add")}
          aria-label={t("links.add")}
          title={t("links.add")}
          onClick={() => setEditing("new")}
        >
          <Plus size={13} strokeWidth={2} />
        </button>
      </div>

      {list.length === 0 && editing !== "new" && (
        <p {...cn("empty")}>{t("links.empty")}</p>
      )}

      {/* Les lignes ont leur propre conteneur : le glissement est borné à
          son rectangle, et le titre comme l'éditeur d'ajout en restent
          dehors. */}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragEnd={onDragEnd}
      >
        <SortableContext
          items={list.map((l) => l.id)}
          strategy={verticalListSortingStrategy}
        >
          <div {...cn("list")}>
            {list.map((l) =>
              editing === l.id ? (
                <Editor
                  key={l.id}
                  link={l}
                  onDone={(name, url) => write(l.id, name, url)}
                />
              ) : (
                <Row
                  key={l.id}
                  link={l}
                  onOpen={() => void openUrl(projectId, l.url, l.name)}
                  onEdit={() => setEditing(l.id)}
                  onRemove={() => remove(l.id)}
                />
              )
            )}
          </div>
        </SortableContext>
      </DndContext>

      {editing === "new" && (
        <Editor
          onDone={(name, url) =>
            // L'identifiant est tiré ici, comme pour les onglets.
            write(
              `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
              name,
              url
            )
          }
        />
      )}
    </div>
  );
}

function Row({
  link,
  onOpen,
  onEdit,
  onRemove,
}: {
  link: Link;
  onOpen: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  // Toute la ligne se glisse : une poignée de quelques pixels demanderait de
  // viser pour un geste qu'on fait à la volée.
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: link.id });
  /** Chaque demande de rafraîchissement l'incrémente : l'icône repart chercher. */
  const [refresh, setRefresh] = useState(0);
  const menu = useContextMenu([
    {
      label: t("common.edit"),
      icon: <SquarePen size={13} strokeWidth={1.75} />,
      onSelect: onEdit,
    },
    {
      label: t("links.refreshIcon"),
      icon: <RefreshCw size={13} strokeWidth={1.75} />,
      onSelect: () => setRefresh((n) => n + 1),
    },
    "separator",
    {
      label: t("common.delete"),
      icon: <Trash2 size={13} strokeWidth={1.75} />,
      danger: true,
      onSelect: onRemove,
    },
  ]);

  return (
    <div
      ref={setNodeRef}
      {...cn("row", { dragging: isDragging })}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
      onContextMenu={menu.open}
    >
      <button {...cn("name")} title={link.url} onClick={onOpen}>
        <Favicon url={link.url} name={link.name} refresh={refresh} />
        <span {...cn("label")}>{link.name}</span>
      </button>
      {menu.portal}
    </div>
  );
}

/**
 * L'icône du site, cherchée par `favicons.rs` ; l'initiale du nom tant qu'on
 * ne l'a pas, et pour de bon si le site n'en a pas.
 *
 * `refresh` au-dessus de zéro passe outre le cache. L'icône affichée reste
 * jusqu'à ce que la nouvelle arrive : pas d'initiale le temps de la requête.
 */
function Favicon({ url, name, refresh }: { url: string; name: string; refresh: number }) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    setSrc(null);
  }, [url]);

  useEffect(() => {
    let live = true;
    void invoke<string | null>("link_favicon", { url, refresh: refresh > 0 })
      .then((s) => live && setSrc(s))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [url, refresh]);

  return src ? (
    <img {...cn("icon")} src={src} alt="" onError={() => setSrc(null)} />
  ) : (
    <span {...cn("icon", "initial")}>{name.charAt(0).toUpperCase()}</span>
  );
}

/**
 * Le nom et l'adresse, ensemble. Entrée valide, Échap abandonne, et une
 * adresse vide n'enregistre rien.
 */
function Editor({
  link,
  onDone,
}: {
  link?: Link;
  onDone: (name: string, url: string) => void;
}) {
  const t = useT();
  const [name, setName] = useState(link?.name ?? "");
  const [url, setUrl] = useState(link?.url ?? "");

  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") onDone(name, url);
    // Abandonner une édition rend la ligne telle qu'elle était.
    if (e.key === "Escape") onDone(link?.name ?? "", link?.url ?? "");
  };

  return (
    <div {...cn("editor")}>
      <input
        autoFocus
        spellCheck={false}
        maxLength={60}
        placeholder={t("links.namePlaceholder")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={keys}
      />
      <input
        spellCheck={false}
        placeholder={t("links.urlPlaceholder")}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={keys}
      />
      <div {...cn("actions")}>
        <button
          {...cn(":btn", ":sm")}
          onClick={() => onDone(link?.name ?? "", link?.url ?? "")}
        >
          {t("common.cancel")}
        </button>
        <button {...cn(":btn", ":sm", ":primary")} onClick={() => onDone(name, url)}>
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}
