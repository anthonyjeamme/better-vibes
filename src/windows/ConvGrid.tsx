import { useEffect, useState, type ReactNode } from "react";
import {
  CircleCheck,
  CircleDashed,
  FileText,
  ListChecks,
  ListOrdered,
  LoaderCircle,
  NotebookPen,
  Plus,
  TriangleAlert,
  X,
} from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { ipc } from "../ipc";
import { useAcpStream, type StreamState } from "../store/acpStream";
import type { Reason } from "../store/attention";
import styles from "./ConvGrid.module.scss";

const cn = getClassName(styles);

/** Ce que la grille lit d'une conversation — rien de plus que l'onglet. */
export interface Tile {
  id: string;
  title: string;
  kind: string;
  pending: boolean;
  color: string;
}

/**
 * Où en est un fil, réduit à ce qu'on lit d'un coup d'œil.
 *
 * **L'ordre décide**, et il suit le coût de l'oubli : ce qui attend l'humain
 * d'abord — un agent bloqué ne repartira pas seul —, puis ce qui travaille,
 * puis ce qui est fini. Un fil peut travailler *et* attendre une permission ;
 * c'est l'attente qu'il faut voir.
 */
type Phase =
  | { is: "needs"; why: "permission" | "form" | "plan" | "push" | "question" }
  | { is: "busy" }
  | { is: "done"; unseen: boolean }
  | { is: "idle" }
  | { is: "dead" };

function phaseOf(s: StreamState, attention: Reason | undefined): Phase {
  if (s.permission) return { is: "needs", why: "permission" };
  if (s.elicitation) return { is: "needs", why: "form" };
  if (s.ask) {
    return {
      is: "needs",
      why: s.ask.plan ? "plan" : s.ask.push ? "push" : "question",
    };
  }
  if (s.status === "busy" || s.status === "starting" || s.inFlight > 0) {
    return { is: "busy" };
  }
  if (s.status === "dead") return { is: "dead" };
  if (s.entries.length > 0 || s.turnSeq > 0) {
    return { is: "done", unseen: attention === "done" };
  }
  return { is: "idle" };
}

/**
 * Le modèle, tel que l'agent l'annonce — jamais deviné. Son nom lisible plutôt
 * que sa valeur, et sans la parenthèse qui l'explique : la tuile n'a la place
 * que pour un mot discret.
 */
function modelOf(s: StreamState): string {
  const o = s.config.find((c) => c.id === "model");
  if (!o?.currentValue) return "";
  const name =
    o.options?.find((x) => x.value === o.currentValue)?.name ?? o.currentValue;
  return name.replace(/\s*\(.*\)\s*$/, "");
}

function KindIcon({ tile, hex }: { tile: Tile; hex: string }) {
  const p = { size: 12, strokeWidth: 1.75 };
  if (tile.kind === "notes") return <NotebookPen {...p} />;
  if (tile.kind === "doc") return <FileText {...p} />;
  if (tile.kind === "chain") return <ListOrdered {...p} />;
  if (tile.kind === "task") return <ListChecks {...p} />;
  return <span {...cn("dot")} style={{ background: hex }} />;
}

/** Un fil d'agent : ceux qui ont un état à montrer. */
const isAgent = (tile: Tile) =>
  !tile.pending &&
  tile.kind !== "notes" &&
  tile.kind !== "doc" &&
  tile.kind !== "chain" &&
  tile.kind !== "task";

function StateIcon({ phase }: { phase: Phase }) {
  const p = { size: 15, strokeWidth: 1.9 };
  switch (phase.is) {
    case "busy":
      return <LoaderCircle {...p} {...cn("spin")} />;
    case "needs":
    case "done":
      return <CircleCheck {...p} />;
    case "dead":
      return <TriangleAlert {...p} />;
    default:
      return <CircleDashed {...p} />;
  }
}

/**
 * Une tuile. **Son propre abonné au flux** : c'est elle qui se redessine quand
 * son fil écrit, pas la grille entière — dix fils qui travaillent ne
 * redessinent que dix cartes de trois lignes.
 */
function Card({
  tile,
  project,
  hex,
  attention,
  onOpen,
  onRemove,
}: {
  tile: Tile;
  project: string;
  hex: string;
  attention: Reason | undefined;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  const t = useT();
  const s = useAcpStream(tile.id);
  const agent = isAgent(tile);
  const phase: Phase = agent ? phaseOf(s, attention) : { is: "idle" };
  const model = agent ? modelOf(s) : "";

  const label = (() => {
    if (!agent) {
      if (tile.pending) return t("grid.newTab");
      return t(`grid.${tile.kind as "notes" | "doc" | "task" | "chain"}`);
    }
    switch (phase.is) {
      case "needs":
        return t(`grid.${phase.why}`);
      case "busy":
        return t("grid.working");
      case "done":
        return t(phase.unseen ? "grid.unseen" : "grid.done");
      case "dead":
        return t("grid.dead");
      default:
        return t("grid.idle");
    }
  })();

  const state =
    phase.is === "done" ? (phase.unseen ? "unseen" : "done") : phase.is;

  return (
    <div
      {...cn("Card", { state, plain: !agent })}
      role="button"
      tabIndex={0}
      title={tile.title || "Untitled"}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div {...cn("head")}>
        <span {...cn("lead")}>
          <KindIcon tile={tile} hex={hex} />
        </span>
        <span {...cn("title")}>
          {tile.pending ? t("conversation.fresh") : tile.title || "Untitled"}
        </span>
        {agent && (
          <span {...cn("state")} aria-label={label}>
            <StateIcon phase={phase} />
          </span>
        )}
      </div>

      <div {...cn("foot")}>
        <span {...cn("label")}>{label}</span>
        <span {...cn("meta")}>
          <span {...cn("project")}>{project}</span>
          {model && <span {...cn("model")}>{model}</span>}
        </span>
      </div>

      {onRemove && (
        <button
          {...cn("remove")}
          title={t("grid.remove")}
          aria-label={t("grid.remove")}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <X size={12} strokeWidth={1.75} />
        </button>
      )}
    </div>
  );
}

/**
 * Les conversations en tuiles, et celle qu'on ouvre par-dessus.
 *
 * **Les fils ne sont pas rendus ici** : c'est l'appelant qui les fournit, tous
 * montés, celui qu'on regarde visible. La grille ne fait que poser le cadre
 * autour — et ce cadre existe même fermé, caché : refermer la modale ne doit
 * ni perdre un brouillon ni couper l'écoute d'un fil qui travaille, sans quoi
 * sa tuile ne saurait plus dire qu'il a fini.
 */
export default function ConvGrid({
  projectId,
  tiles,
  opened,
  attention,
  hexOf,
  onOpen,
  onClose,
  onCreate,
  onRemove,
  threads,
}: {
  projectId: string;
  tiles: Tile[];
  opened: string | null;
  attention: Record<string, Reason>;
  hexOf: (color: string) => string;
  onOpen: (id: string) => void;
  onClose: () => void;
  onCreate: () => void;
  onRemove?: (id: string) => void;
  threads: ReactNode;
}) {
  const t = useT();
  const [project, setProject] = useState("");
  useEffect(() => {
    void ipc.getProject(projectId).then((p) => setProject(p?.name ?? ""));
  }, [projectId]);

  // Échap referme — sauf si quelqu'un dans le fil l'a déjà pris (un menu, une
  // modale à l'intérieur) : ceux-là l'arrêtent en capture, et un événement
  // arrêté n'arrive jamais jusqu'ici.
  useEffect(() => {
    if (!opened) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [opened, onClose]);

  const current = tiles.find((x) => x.id === opened) ?? null;

  return (
    <div {...cn("ConvGrid")}>
      <section {...cn("group")}>
        <header {...cn("groupHead")}>
          <h3>{project}</h3>
          <span>{t("grid.count", { n: String(tiles.length) })}</span>
        </header>
        <div {...cn("tiles")}>
          {tiles.map((tile) => (
            <Card
              key={tile.id}
              tile={tile}
              project={project}
              hex={hexOf(tile.color)}
              attention={attention[tile.id]}
              onOpen={() => onOpen(tile.id)}
              onRemove={
                onRemove && tiles.length > 1
                  ? () => onRemove(tile.id)
                  : undefined
              }
            />
          ))}
          <button {...cn("Card", "add")} onClick={onCreate}>
            <Plus size={16} strokeWidth={1.75} />
            {t("conversation.fresh")}
          </button>
        </div>
      </section>

      <div {...cn("stage", { open: !!current })}>
        <div {...cn("scrim")} onMouseDown={onClose} />
        <section {...cn("sheet")} role="dialog" aria-modal="true">
          {current && (
            <header {...cn("sheetHead")}>
              <span {...cn("lead")}>
                <KindIcon tile={current} hex={hexOf(current.color)} />
              </span>
              <span {...cn("sheetTitle")}>
                {current.pending
                  ? t("conversation.fresh")
                  : current.title || "Untitled"}
              </span>
              <span {...cn("sheetProject")}>{project}</span>
              <button
                {...cn(":icon")}
                title={t("grid.close")}
                aria-label={t("grid.close")}
                onClick={onClose}
              >
                <X size={15} strokeWidth={1.75} />
              </button>
            </header>
          )}
          <div {...cn("sheetBody")}>{threads}</div>
        </section>
      </div>
    </div>
  );
}
