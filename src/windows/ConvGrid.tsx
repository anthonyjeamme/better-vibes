import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Archive,
  ArrowUp,
  ChevronDown,
  ChevronRight,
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
  Snowflake,
  TriangleAlert,
  Workflow,
  X,
} from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../ipc";
import ModelBadge from "../components/ModelBadge";
import { useAgentStream, type StreamState } from "../store/agentStream";
import type { Reason } from "../store/attention";
import { settled, summarize, useThreadRows, type Row } from "../lib/threadGit";
import { isOld, type Family } from "../lib/gridAge";
import { tileWork } from "../lib/process";
import { useProcesses } from "../store/process";
import { GAP, gridLayout } from "../lib/gridLayout";
import { prefs, usePrefs, usePrefsReady } from "../store/prefs";
import styles from "./ConvGrid.module.scss";

const cn = getClassName(styles);

/** Ce que la grille lit d'une conversation — rien de plus que l'onglet. */
export interface Tile {
  id: string;
  title: string;
  kind: string;
  pending: boolean;
  color: string;
  /** Pour un onglet de process : l'identifiant de sa tâche. */
  doc: string;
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

/**
 * **Le flux sait-il déjà où en est ce fil ?** Au lancement, chaque fil passe
 * par « pas démarré » puis « démarrage » avant de dire son vrai état : tant
 * que rien de tout ça n'est tranché, c'est le dernier état connu (`cache`)
 * qui s'affiche, pas un sablier.
 */
function known(s: StreamState): boolean {
  return (
    !!s.permission ||
    !!s.elicitation ||
    !!s.ask ||
    s.inFlight > 0 ||
    s.status === "ready" ||
    s.status === "busy" ||
    s.status === "dead"
  );
}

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
 * Les familles du décompte en tête de grille. Plus grossières que `Phase` :
 * on y lit combien travaillent, combien attendent, combien ont cassé, combien
 * ont refroidi — le reste est « prêt », qu'il soit fini, arrêté ou pas
 * commencé.
 */
type Bucket = Family;

const BUCKETS: Bucket[] = ["busy", "needs", "failed", "cold", "ready"];

/** Froid ne prime que sur le calme : ce qui travaille, attend ou a cassé
 *  garde sa couleur. */
const calm = (phase: Phase) =>
  phase.is !== "busy" && phase.is !== "needs" && phase.is !== "failed";

function bucketOf(phase: Phase, cold: boolean): Bucket {
  if (!calm(phase)) return phase.is as Bucket;
  return cold ? "cold" : "ready";
}

/** Ce qu'une tuile dit à la grille : sa famille, et son état s'il est sûr. */
interface Report {
  bucket: Bucket;
  live: Phase | null;
  /** Quelque chose à commiter ou à pousser : le fil attend encore l'humain. */
  owes: boolean;
}

/**
 * **Les derniers états connus, gardés sur le PC** (dans les préférences, une
 * clé par projet) pour que la grille s'ouvre sur eux plutôt que sur dix
 * sabliers. Un fil « au travail » n'y entre jamais : au relancement rien ne
 * tourne, et l'afficher serait mentir le temps du démarrage.
 */
const CACHE = (projectId: string) => `gridStatus:${projectId}`;

function readCache(raw: string): Record<string, Phase> {
  try {
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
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
  if (tile.kind === "process") return <Workflow {...p} />;
  if (tile.kind === "task") return <ListChecks {...p} />;
  return <span {...cn("dot")} style={{ background: hex }} />;
}

/** Un fil d'agent : ceux qui ont un état à montrer. */
const isAgent = (tile: Tile) =>
  !tile.pending &&
  tile.kind !== "notes" &&
  tile.kind !== "doc" &&
  tile.kind !== "chain" &&
  tile.kind !== "process" &&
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
function GitBadge({ rows }: { rows: Row[] }) {
  const t = useT();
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
  cached,
  cold,
  aged = false,
  hidden = false,
  open = false,
  onOpen,
  onRemove,
  onReport,
  remembered,
  work,
}: {
  tile: Tile;
  projectId: string;
  project: string;
  hex: string;
  remembered?: { provider: string; model: string };
  /** Ses tâches de process : au travail, ou en attente de l'humain. */
  work: "busy" | "needs" | null;
  attention: Reason | undefined;
  cached?: Phase;
  cold: boolean;
  /** Rangée dans « Plus d'un jour » : grisée. */
  aged?: boolean;
  /** Dans la partie repliée : montée mais pas montrée. */
  hidden?: boolean;
  /** Celle qu'on regarde dans la modale : toujours pleine. */
  open?: boolean;
  onOpen: () => void;
  onRemove?: () => void;
  onReport: (id: string, report: Report | null) => void;
}) {
  const t = useT();
  const s = useAgentStream(tile.id);
  const agent = isAgent(tile);
  const sure = agent && known(s);
  const live: Phase | null = sure ? phaseOf(s, attention) : null;
  const own: Phase = !agent
    ? { is: "idle" }
    : live ?? (cached && cached.is !== "busy" ? cached : phaseOf(s, attention));
  // Une tâche de process au travail fait travailler sa tuile — sauf si le fil
  // lui-même attend l'humain ou a cassé : ça passe devant.
  const lent = calm(own) ? work : null;
  const phase: Phase =
    lent === "busy" ? { is: "busy" } : lent === "needs" ? { is: "needs", why: "question" } : own;
  const stateful = agent || !!lent;
  const frozen = agent && cold && calm(phase);

  // La tuile dit sa famille à la grille, qui en tient le décompte et le
  // cache — et seulement quand elle change : un fil qui écrit ne redessine
  // pas la grille. La clé tient en une chaîne pour que l'effet compare juste.
  const bucket = stateful ? bucketOf(phase, cold) : null;
  const liveKey = live ? JSON.stringify(live) : "";
  const { rows } = useThreadRows(projectId, tile.id, agent);
  const owes = rows.length > 0 && !settled(summarize(rows));
  useEffect(() => {
    onReport(
      tile.id,
      bucket
        ? { bucket, live: liveKey ? (JSON.parse(liveKey) as Phase) : null, owes }
        : null
    );
  }, [tile.id, bucket, liveKey, owes, onReport]);
  useEffect(() => () => onReport(tile.id, null), [tile.id, onReport]);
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
    if (lent) return t(lent === "busy" ? "grid.processWorking" : "process.waiting");
    if (!agent) {
      if (tile.pending) return t("grid.newTab");
      return t(`grid.${tile.kind as "notes" | "doc" | "task" | "chain" | "process"}`);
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
      {...cn("Card", { state, plain: !stateful, cold: frozen, aged, open })}
      hidden={hidden}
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
        {agent && cold && (
          <span {...cn("flake")} title={t("grid.coldHint")}>
            <Snowflake size={13} strokeWidth={1.9} />
          </span>
        )}
        {stateful && (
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
        {agent && <GitBadge rows={rows} />}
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
  sheet: current,
  attention,
  cold,
  stale,
  hexOf,
  onOpen,
  onClose,
  onCreate,
  onRemove,
  onArchive,
  threads,
}: {
  projectId: string;
  tiles: Tile[];
  /** Ce qu'on regarde par-dessus — pas toujours une tuile : un fichier ouvert
   *  depuis l'arbre, la conversation d'un agent autonome. */
  sheet: Tile | null;
  attention: Record<string, Reason>;
  cold: ReadonlySet<string>;
  /** Plus d'un jour sans servir. */
  stale: ReadonlySet<string>;
  hexOf: (color: string) => string;
  onOpen: (id: string) => void;
  onClose: () => void;
  onCreate: () => void;
  onRemove?: (id: string) => void;
  onArchive: (ids: string[]) => void;
  threads: ReactNode;
}) {
  const t = useT();
  const opened = current?.id ?? null;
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

  const remembered = useRemembered(projectId);
  const { runs, asks } = useProcesses(projectId);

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

  const [reports, setReports] = useState<Record<string, Report>>({});
  const onReport = useCallback((id: string, report: Report | null) => {
    setReports((prev) => {
      const before = prev[id];
      if (
        before === report ||
        (before && report && before.bucket === report.bucket &&
          before.owes === report.owes &&
          JSON.stringify(before.live) === JSON.stringify(report.live))
      ) {
        return prev;
      }
      const next = { ...prev };
      if (report) next[id] = report;
      else delete next[id];
      return next;
    });
  }, []);

  const prefsReady = usePrefsReady();
  const cacheRaw = usePrefs()[CACHE(projectId)] ?? "";
  const cache = useMemo(() => readCache(cacheRaw), [cacheRaw]);

  // Le cache suit les états sûrs, une seconde après le dernier changement :
  // un fil qui finit son tour n'écrit qu'une fois. Les fils fermés en sortent.
  const ids = tiles.map((x) => x.id).join("\n");
  useEffect(() => {
    // Pas avant d'avoir lu le fichier : on écraserait ce qu'il gardait des
    // fils qui n'ont pas encore parlé.
    if (!prefsReady) return;
    const next: Record<string, Phase> = {};
    for (const id of ids ? ids.split("\n") : []) {
      const live = reports[id]?.live;
      const keep = live && live.is !== "busy" ? live : cache[id];
      if (keep) next[id] = keep;
    }
    const body = JSON.stringify(next);
    if (body === JSON.stringify(cache)) return;
    const timer = setTimeout(() => prefs.write(CACHE(projectId), body), 1000);
    return () => clearTimeout(timer);
  }, [prefsReady, reports, ids, cache, projectId]);

  const tally: Record<Bucket, number> = { busy: 0, needs: 0, failed: 0, cold: 0, ready: 0 };
  for (const tile of tiles) {
    const b = reports[tile.id]?.bucket;
    if (b) tally[b] += 1;
  }
  const tallyLabel: Record<Bucket, string> = {
    busy: t("grid.tallyBusy"),
    needs: t("grid.tallyNeeds"),
    failed: t("grid.tallyFailed"),
    cold: t("grid.tallyCold"),
    ready: t("grid.tallyReady"),
  };
  const shown = BUCKETS.filter((b) => tally[b] > 0);

  // En haut ce qui a servi dans la journée, ou attend encore l'humain ; en
  // bas, replié, ce qui dort depuis plus d'un jour (`isOld`).
  const old = tiles.filter((x) =>
    isOld({
      stale: stale.has(x.id),
      family: reports[x.id]?.bucket,
      owes: !!reports[x.id]?.owes,
    })
  );
  const oldIds = new Set(old.map((x) => x.id));
  const recent = tiles.filter((x) => !oldIds.has(x.id));
  const [unfolded, setUnfolded] = useState(false);

  const { cols, card } = gridLayout(recent.length || old.length, width || 1200);
  const cardOf = (tile: Tile, aged: boolean) => (
    <Card
      key={tile.id}
      aged={aged}
      hidden={aged && !unfolded}
      open={tile.id === opened}
      tile={tile}
      projectId={projectId}
      project={project}
      hex={hexOf(tile.color)}
      attention={attention[tile.id]}
      remembered={remembered[tile.id]}
      work={tileWork(tile, runs, asks)}
      cached={cache[tile.id]}
      cold={cold.has(tile.id)}
      onOpen={() => onOpen(tile.id)}
      onReport={onReport}
      onRemove={
        onRemove && tiles.length > 1 ? () => onRemove(tile.id) : undefined
      }
    />
  );

  return (
    <div {...cn("ConvGrid")}>
      <section {...cn("group")} ref={box}>
        <header {...cn("groupHead")}>
          <h3>{project}</h3>
          <span>{t("grid.count", { n: String(tiles.length) })}</span>
        </header>
        {/* Rien à compter tant qu'il n'y a qu'un seul état : le décompte ne
            sert qu'à départager. */}
        {shown.length > 1 && (
          <div {...cn("tally")} role="status" aria-label={t("grid.tally")}>
            {shown.map((b) => (
              <span key={b} {...cn("chip", b)}>
                <span {...cn("pip")} />
                {tallyLabel[b]}
                <b>{tally[b]}</b>
              </span>
            ))}
          </div>
        )}
        {/* Un seul conteneur pour les deux parties : une tuile qui change de
            côté glisse à sa place sans être remontée — remontée, elle oublierait
            son état git et repartirait aussitôt de l'autre côté. Repliée, la
            partie du bas reste montée, cachée : ses tuiles continuent de dire
            leur état, et une qui se met à attendre remonte d'elle-même. */}
        <div
          {...cn("tiles", { single: tiles.length === 1 })}
          style={{
            maxWidth: cols * card + (cols - 1) * GAP,
            gap: GAP,
            ["--card" as string]: `${card}px`,
          }}
        >
          {recent.map((tile) => cardOf(tile, false))}
          {old.length > 0 && (
            <div {...cn("oldHead")} key=":old">
              <button
                {...cn("fold")}
                aria-expanded={unfolded}
                onClick={() => setUnfolded((v) => !v)}
              >
                {unfolded ? (
                  <ChevronDown size={14} strokeWidth={1.75} />
                ) : (
                  <ChevronRight size={14} strokeWidth={1.75} />
                )}
                {t("grid.oldTitle")}
                <span>{old.length}</span>
              </button>
              <button
                {...cn("archiveAll")}
                title={t("grid.archiveAllHint")}
                onClick={() => onArchive(old.map((x) => x.id))}
              >
                <Archive size={13} strokeWidth={1.75} />
                {t("grid.archiveAll")}
              </button>
            </div>
          )}
          {old.map((tile) => cardOf(tile, true))}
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
              {/* Un fichier : son nom suffit, pas d'icône. */}
              {current.kind !== "doc" && (
                <span {...cn("lead")}>
                  <KindIcon tile={current} hex={hexOf(current.color)} />
                </span>
              )}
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
