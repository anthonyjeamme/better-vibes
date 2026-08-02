import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, ChevronRight, GitBranch, History, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { useFold } from "../lib/fold";
import { useAcpStream } from "../store/acpStream";
import GitHistory from "./GitHistory";
import PushConfirm from "./PushConfirm";
import type { Repo } from "./CommitConfirm";
import styles from "./Git.module.scss";

const cn = getClassName(styles);

/**
 * The project's git situation — derived, never stored, so never stale.
 *
 * Pushing is **global and explicit**, not hooked to closing a task: a commit
 * can be caught back, a release can't. And a project holds N repositories, so
 * each is pushed for itself.
 */
export default function Git({
  projectId,
  refreshKey = 0,
}: {
  projectId: string;
  /** Bumped by the workshop after a commit: the state has just changed. */
  refreshKey?: number;
}) {
  const t = useT();
  const { turnSeq } = useAcpStream();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Repo | null>(null);
  const [pushing, setPushing] = useState<Repo | null>(null);

  const reload = useCallback(async () => {
    try {
      setRepos(await invoke<Repo[]>("git_repos", { projectId }));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [projectId]);

  /**
   * The last known state, painted immediately, while the real one is computed.
   *
   * This isn't a breach of “derived, never stored”: nothing is kept beyond the
   * time of a new derivation. It avoids an empty panel that fills two seconds
   * later, which reads as “there is nothing”.
   */
  useEffect(() => {
    let dead = false;
    void invoke<Repo[]>("git_repos_cached", { projectId }).then((r) => {
      if (!dead && r.length) setRepos((cur) => cur ?? r);
    });
    return () => {
      dead = true;
    };
  }, [projectId]);

  /**
   * The panel keeps itself up to date — a “refresh” button would be the
   * admission that we don't know when the state changes.
   *
   * Three triggers: on opening, at the end of every agent turn (the files have
   * probably just moved), and a slow watch for what we don't see — a commit
   * made in a terminal, for instance.
   *
   * The watch stops when the window isn't visible: on a project with thirty
   * repositories, best not to fire thirty `git status` into the void.
   */
  useEffect(() => {
    void reload();

    const tick = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const timer = window.setInterval(tick, 8000);
    document.addEventListener("visibilitychange", tick);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [reload]);

  // A task has just finished, or we've just committed: the state has changed.
  useEffect(() => {
    void reload();
  }, [turnSeq, refreshKey, reload]);


  // We only show what asks for something: commits to push, or work in
  // progress. A clean, up-to-date repository has nothing to say.
  const [open, toggle] = useFold(`git:${projectId}`);

  const notable = (repos ?? []).filter(
    (r) => (r.ahead ?? 0) > 0 || r.changes.length > 0
  );

  if (repos && notable.length === 0 && !error) return null;

  return (
    <div {...cn(":panel", "Git")}>
      {/* The title **is** the handle: a large target, and nothing more to aim
          at than a word you're already reading. */}
      <button {...cn(":panel-title", ":fold", { ":folded": !open })} onClick={toggle}>
        <ChevronRight
          size={11}
          strokeWidth={2.25}
          {...cn(":chevron", { open })}
        />
        <GitBranch size={12} strokeWidth={1.75} />
        Git
      </button>

      {/* The modals stay outside the fold: folding while you're looking at a
          history would make it disappear under your fingers. */}
      {history && (
        <GitHistory
          repo={history}
          projectId={projectId}
          onClose={() => setHistory(null)}
        />
      )}

      {pushing && (
        <PushConfirm
          repo={pushing}
          projectId={projectId}
          onClose={() => setPushing(null)}
          onPushed={() => {
            setPushing(null);
            void reload();
          }}
        />
      )}

      {open && (
        <>
          {error && (
            <div {...cn("error")}>
              <TriangleAlert size={13} strokeWidth={1.75} />
              <span>{error}</span>
            </div>
          )}

          {notable.map((r) => (
        <div key={r.path || "."} {...cn("repo")}>
          <button
            {...cn("line", "clickable")}
            title={t("git.history")}
            onClick={() => setHistory(r)}
          >
            <History size={12} strokeWidth={1.75} />
            <span {...cn("name")}>{r.name}</span>
            <span {...cn(":pill")}>{r.branch}</span>
          </button>
          <div {...cn("line")}>
            <span {...cn("meta")}>
              {r.changes.length > 0 &&
                `${r.changes.length} modif${r.changes.length > 1 ? "s" : ""}`}
              {r.changes.length > 0 && (r.ahead ?? 0) > 0 && " · "}
              {(r.ahead ?? 0) > 0 && `${r.ahead} à push`}
            </span>
            {(r.ahead ?? 0) > 0 && (
              <button {...cn(":btn", ":sm")} onClick={() => setPushing(r)}>
                <ArrowUp size={12} strokeWidth={2} />
                Push
              </button>
            )}
          </div>
        </div>
      ))}
        </>
      )}
    </div>
  );
}
