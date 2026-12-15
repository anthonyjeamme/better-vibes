import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp,
  Check,
  CircleCheck,
  GitCommitHorizontal,
  CircleDashed,
  CircleStop,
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
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../ipc";
import ModelBadge from "../components/ModelBadge";
import { useAgentStream, type StreamState } from "../store/agentStream";
import type { Reason } from "../store/attention";
import { summarize, useThreadRows } from "../lib/threadGit";
import { GAP, gridLayout } from "../lib/gridLayout";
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
  // Deux fins, deux couleurs : un arrêt est neutre, seule une panne est rouge.
  // La distinction vient de l'état (`failed`), pas d'ici.
  | { is: "stopped" }
  | { is: "failed" };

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
  if (s.status === "dead") return { is: s.failed ? "failed" : "stopped" };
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
function modelOf(s: StreamState): { value: string; label: string } | null {
  const o = s.config.find((c) => c.id === "model");
  if (!o?.currentValue) return null;
  const name =
    o.options?.find((x) => x.value === o.currentValue)?.name ?? o.currentValue;
  return { value: o.currentValue, label: name.replace(/\s*\(.*\)\s*$/, "") };
}

type Remembered = Record<string, { provider: string; model: string }>;

/**
 * Le modèle retenu pour les fils qu'on n'a pas encore rouverts : leur agent ne
 * l'a pas annoncé, mais le pointeur de session s'en souvient. Lu une fois par
 * projet.
 */
function useRemembered(projectId: string): Remembered {
  const [models, setModels] = useState<Remembered>({});
  useEffect(() => {
    void invoke<Remembered>("agent_models", { projectId })
      .then(setModels)
      .catch(() => {});
  }, [projectId]);
  return models;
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
    case "failed":
      return <TriangleAlert {...p} />;
    case "stopped":
      return <CircleStop {...p} />;
    default:
      return <CircleDashed {...p} />;
  }
}

/**
 * **Où en est dans git ce que CE fil a écrit** — pas le dépôt entier : le
 * travail des autres fils brouillerait le signal. Trois états, du plus pressé
 * au plus calme ; rien du tout pour un fil qui n'a rien modifié.
 */
function GitBadge({ projectId, thread }: { projectId: string; thread: string }) {
  const t = useT();
  const { rows } = useThreadRows(projectId, thread);
  if (rows.length === 0) return null;
  const g = summarize(rows);
  if (g.dirty.length > 0) {
    return (
      <span {...cn("git", "dirty")} title={t("grid.gitDirtyHint")}>
        <GitCommitHorizontal size={11} strokeWidth={2} />
        {t("grid.gitDirty", { count: g.dirty.length })}
      </span>
    );
  }
  if (g.commits > 0) {
    return (
      <span {...cn("git", "unpushed")} title={t("grid.gitUnpushedHint")}>
        <ArrowUp size={11} strokeWidth={2} />
        {t("grid.gitUnpushed", { count: g.commits })}
      </span>
    );
  }
  return (
    <span {...cn("git", "pushed")} title={t("grid.gitPushedHint")}>
      <Check size={11} strokeWidth={2.25} />
      {t("grid.gitPushed")}
    </span>
  );
}

/**
 * Une tuile. **Son propre abonné au flux** : c'est elle qui se redessine quand
 * son fil écrit, pas la grille entière — dix fils qui travaillent ne
 * redessinent que dix cartes de trois lignes.
 */
function Card({
  tile,
  projectId,
  project,
  hex,
  attention,
  onOpen,
  onRemove,
  remembered,
}: {
  tile: Tile;
  projectId: string;
  project: string;
  hex: string;
  remembered?: { provider: string; model: string };
  attention: Reason | undefined;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  const t = useT();
  const s = useAgentStream(tile.id);
  const agent = isAgent(tile);
  const phase: Phase = agent ? phaseOf(s, attention) : { is: "idle" };
  const model = agent
    ? modelOf(s) ??
      (remembered
        ? {
            value: remembered.provider === "codex" ? `codex:${remembered.model}` : remembered.model,
            label: remembered.model,
          }
        : null)
    : null;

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
      case "stopped":
        return t("grid.stopped");
      case "failed":
        return t("grid.failed");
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
        <div {...cn("info")}>
          <span {...cn("label")}>{label}</span>
          <span {...cn("meta")}>
            <span {...cn("project")}>{project}</span>
            {model && <ModelBadge {...cn("model")} value={model.value} label={model.label} />}
          </span>
        </div>
        {agent && <GitBadge projectId={projectId} thread={tile.id} />}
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
  const remembered = useRemembered(projectId);

  // La largeur décide des colonnes (`gridLayout`) : on la lit, et on la relit
  // quand la fenêtre change de taille.
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const { cols, card } = gridLayout(tiles.length, width || 1200);

  return (
    <div {...cn("ConvGrid")}>
      <section {...cn("group")} ref={box}>
        <header {...cn("groupHead")}>
          <h3>{project}</h3>
          <span>{t("grid.count", { n: String(tiles.length) })}</span>
        </header>
        <div
          {...cn("tiles", { single: tiles.length === 1 })}
          style={{
            maxWidth: cols * card + (cols - 1) * GAP,
            gap: GAP,
            ["--card" as string]: `${card}px`,
          }}
        >
          {tiles.map((tile) => (
            <Card
              key={tile.id}
              tile={tile}
              projectId={projectId}
              project={project}
              hex={hexOf(tile.color)}
              attention={attention[tile.id]}
              remembered={remembered[tile.id]}
              onOpen={() => onOpen(tile.id)}
              onRemove={
                onRemove && tiles.length > 1
                  ? () => onRemove(tile.id)
                  : undefined
              }
            />
          ))}
        </div>
        <button {...cn("add")} onClick={onCreate}>
          <Plus size={14} strokeWidth={1.75} />
          {t("conversation.fresh")}
        </button>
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
