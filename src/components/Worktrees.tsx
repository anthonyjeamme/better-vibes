import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, ChevronRight, Copy, FolderGit2, FolderTree, GitBranch, RotateCw, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { useFold } from "../lib/fold";
import ContextMenu from "./ContextMenu";
import Modal from "./Modal";
import styles from "./Worktrees.module.scss";

const cn = getClassName(styles);

/** Ce que rend `worktrees_list` (`worktrees.rs`). */
interface Tree {
  name: string;
  path: string;
  branch: string | null;
  head: string;
  main: boolean;
  repo: string;
  changes: number;
  unpushed: number | null;
  misplaced: boolean;
  missing: boolean;
}

/** Ce que rend `migration_plan` (`migrate.rs`). */
interface Plan {
  needed: boolean;
  interrupted: boolean;
  blockers: string[];
  worktrees: { from: string; to: string }[];
  changes: number;
  tracked: string[];
  reinstall: boolean;
}

/** Quatre processus git par worktree : on ne les relance pas toutes les deux secondes. */
const EVERY = 20_000;

/**
 * Les worktrees du projet, sous ses services : où ils sont, où ils en sont.
 *
 * Un projet qui n'a que son dépôt n'a rien à montrer, sauf s'il reste à ranger.
 */
export default function Worktrees({
  projectId,
  refreshKey,
  onMoved,
}: {
  projectId: string;
  refreshKey: number;
  /** Le dépôt a changé de dossier : le panneau Git et les fichiers se relisent. */
  onMoved: () => void;
}) {
  const t = useT();
  const [trees, setTrees] = useState<Tree[]>([]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [opened, setOpened] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [open, toggle] = useFold(`worktrees:${projectId}`);

  // Où étaient les dépôts à la lecture d'avant. Comparer plutôt que se fier au
  // bouton : un projet se range aussi depuis une autre fenêtre, ou un agent.
  const places = useRef<{ project: string; at: string } | null>(null);
  const moved = useRef(onMoved);
  moved.current = onMoved;

  const refresh = useCallback(async () => {
    setReading(true);
    try {
      const [list, next] = await Promise.all([
        invoke<Tree[]>("worktrees_list", { projectId }),
        invoke<Plan>("migration_plan", { projectId }),
      ]);
      setTrees(list);
      setPlan(next);
      setError("");
      const at = list.filter((w) => w.main).map((w) => w.path).join("\n");
      const before = places.current;
      places.current = { project: projectId, at };
      if (before?.project === projectId && before.at !== at) moved.current();
    } catch (e) {
      setError(String(e));
    } finally {
      setReading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, EVERY);
    return () => window.clearInterval(timer);
  }, [refresh, refreshKey]);

  const todo = plan?.needed || plan?.interrupted;
  if (!error && !todo && trees.every((w) => w.main)) return null;
  const several = new Set(trees.map((w) => w.repo)).size > 1;

  return (
    <div {...cn("Worktrees")}>
      <div {...cn("head")}>
        <button {...cn("foldName")} onClick={toggle}>
          <ChevronRight size={11} strokeWidth={2.25} {...cn(":chevron", { open })} />
          {t("worktrees.title")}
        </button>
        <button
          {...cn(":icon", "tool")}
          title={t("worktrees.refresh")}
          aria-label={t("worktrees.refresh")}
          disabled={reading}
          onClick={() => void refresh()}
        >
          <RotateCw size={12} strokeWidth={1.75} />
        </button>
      </div>

      {open && error && <p {...cn("error")}>{error}</p>}

      {open &&
        trees.map((w) => (
          <ContextMenu
            key={w.path}
            options={[
              {
                label: t("worktrees.copyPath"),
                icon: <Copy size={13} strokeWidth={1.75} />,
                onSelect: () => void navigator.clipboard.writeText(w.path),
              },
            ]}
          >
            <div {...cn("tree", { gone: w.missing })} title={w.path}>
              <div {...cn("name")}>
                {w.main ? <FolderGit2 size={13} strokeWidth={1.75} /> : <FolderTree size={13} strokeWidth={1.75} />}
                <span>{several && !w.main ? `${w.repo} · ${w.name}` : w.name}</span>
                {w.main && <em>{t("worktrees.main")}</em>}
              </div>
              <div {...cn("branch")}>
                <GitBranch size={11} strokeWidth={1.75} />
                <span>{w.branch ?? t("worktrees.detached", { head: w.head })}</span>
              </div>
              <div {...cn("marks")}>
                {w.missing && <span {...cn("mark", "warn")}>{t("worktrees.missing")}</span>}
                {w.misplaced && (
                  <span {...cn("mark", "warn")} title={t("worktrees.misplacedHint")}>
                    <TriangleAlert size={10} strokeWidth={2} />
                    {t("worktrees.misplaced")}
                  </span>
                )}
                {w.changes > 0 && <span {...cn("mark", "work")}>{t("worktrees.changes", { count: w.changes })}</span>}
                {!!w.unpushed && (
                  <span {...cn("mark", "work")}>
                    <ArrowUp size={10} strokeWidth={2} />
                    {t("worktrees.unpushed", { count: w.unpushed })}
                  </span>
                )}
                {!w.missing && w.changes === 0 && !w.unpushed && <span {...cn("mark")}>{t("worktrees.clean")}</span>}
              </div>
            </div>
          </ContextMenu>
        ))}

      {open && todo && (
        <button {...cn(":btn", ":sm")} onClick={() => setOpened(true)}>
          {t(plan?.interrupted ? "worktrees.interrupted" : "worktrees.tidy")}
        </button>
      )}

      {opened && plan && (
        <Tidy
          projectId={projectId}
          plan={plan}
          onClose={() => {
            setOpened(false);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

/** Ce qui va bouger, avant que rien ne bouge. */
function Tidy({ projectId, plan, onClose }: { projectId: string; plan: Plan; onClose: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const undo = plan.interrupted;

  const run = async () => {
    setBusy(true);
    setError("");
    try {
      await invoke("migration_run", { projectId, undo });
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t(undo ? "worktrees.undoTitle" : "worktrees.tidyTitle")}
      subtitle={t(undo ? "worktrees.undoHint" : "worktrees.tidyHint")}
      onClose={() => !busy && onClose()}
    >
      <div {...cn("tidy")}>
        {!undo && (
          <ul {...cn("moves")}>
            <li>
              <span>{t("worktrees.repoMoves")}</span>
              <span>→ main</span>
            </li>
            {plan.worktrees.map((m) => (
              <li key={m.from}>
                <span>{m.from}</span>
                <span>→ {m.to}</span>
              </li>
            ))}
          </ul>
        )}
        {plan.changes > 0 && <p>{t("worktrees.pending", { count: plan.changes })}</p>}
        {plan.tracked.length > 0 && <p>{t("worktrees.tracked", { files: plan.tracked.join(", ") })}</p>}
        {plan.reinstall && <p>{t("worktrees.reinstall")}</p>}
        {plan.blockers.length > 0 && (
          <div {...cn("blockers")}>
            <strong>{t("worktrees.blocked")}</strong>
            {plan.blockers.map((b) => (
              <p key={b}>{b}</p>
            ))}
          </div>
        )}
        {error && <p {...cn("error")}>{error}</p>}
        <div {...cn("actions")}>
          <button {...cn(":btn", ":sm", ":primary")} disabled={busy || plan.blockers.length > 0} onClick={() => void run()}>
            {t(busy ? "worktrees.working" : undo ? "worktrees.undo" : "worktrees.run")}
          </button>
          <button {...cn(":btn", ":sm", ":ghost")} disabled={busy} onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
