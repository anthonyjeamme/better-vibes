import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowDown, GitBranch, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import type { Repo } from "./CommitConfirm";
import styles from "./PullConfirm.module.scss";

const cn = getClassName(styles);

interface Commit {
  hash: string;
  date: string;
  author: string;
  subject: string;
}

interface FileChange {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

interface Incoming {
  commits: Commit[];
  files: FileChange[];
}

/**
 * What is about to land, before it lands.
 *
 * The mirror of `PushConfirm`, and deliberately poorer. Before a push the
 * question is *what am I publishing* — it triggers CI, it notifies people, and
 * it can't be caught back, so it earns a screen that groups and explains.
 * Before a pull the question is smaller and sharper: **what is about to change
 * under me**. A list of commits and a list of files answers it entirely.
 *
 * The two refusals are shown here rather than discovered afterwards:
 *
 *   - **a diverged branch.** We pull with `--ff-only`, so this stops. Merging
 *     on its own would be the machine settling something in the history that
 *     nobody saw (§1);
 *   - **local changes.** Git will refuse and name the files better than we
 *     could, but the count is on screen first so the refusal isn't a surprise.
 *
 * Neither is an error. They're states, in the colour of *your turn*.
 */
export default function PullConfirm({
  repo,
  projectId,
  onClose,
  onPulled,
}: {
  repo: Repo;
  projectId: string;
  onClose: () => void;
  onPulled: () => void;
}) {
  const t = useT();
  const [incoming, setIncoming] = useState<Incoming | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    void invoke<Incoming>("git_incoming", { projectId, repo: repo.path })
      .then(setIncoming)
      .catch((e) => setError(String(e)));
  }, [projectId, repo.path]);

  const diverged = (repo.ahead ?? 0) > 0;
  const dirty = repo.changes.length;

  const pull = async () => {
    setWorking(true);
    setError("");
    try {
      await invoke<string>("git_pull", { projectId, repo: repo.path });
      onPulled();
    } catch (e) {
      setError(String(e));
      setWorking(false);
    }
  };

  const files = incoming?.files ?? [];
  const added = files.reduce((n, f) => n + f.added, 0);
  const deleted = files.reduce((n, f) => n + f.deleted, 0);

  return (
    <Modal
      title={t("pull.title")}
      subtitle={t("pull.subtitle", { repo: repo.name, branch: repo.branch })}
      onClose={onClose}
    >
      <div {...cn("PullConfirm")}>
        {error && (
          <div {...cn("error")}>
            <TriangleAlert size={13} strokeWidth={1.75} />
            <span>{error}</span>
          </div>
        )}

        {/* Said before the button, not after the failure. */}
        {diverged && (
          <div {...cn("warn")}>
            <GitBranch size={13} strokeWidth={1.75} />
            <span>{t("pull.diverged", { count: repo.ahead ?? 0 })}</span>
          </div>
        )}
        {!diverged && dirty > 0 && (
          <div {...cn("warn")}>
            <TriangleAlert size={13} strokeWidth={1.75} />
            <span>{t("pull.dirty", { count: dirty })}</span>
          </div>
        )}

        {!incoming && !error && <p {...cn("hint")}>{t("pull.reading")}</p>}

        {incoming && (
          <>
            {/* The size of what's arriving, first: it's the one thing you
                always read. */}
            <div {...cn("tally")}>
              <span {...cn("count")}>
                {t("pull.commits", { count: incoming.commits.length })}
              </span>
              <span {...cn("files")}>
                {t("pull.files", { count: files.length })}
              </span>
              <span {...cn("plus")}>+{added}</span>
              <span {...cn("minus")}>−{deleted}</span>
            </div>

            <div {...cn("columns")}>
              <div {...cn("col")}>
                <h3 {...cn("colhead")}>{t("push.commits")}</h3>
                {incoming.commits.map((c) => (
                  <div key={c.hash} {...cn("commit")}>
                    <span {...cn("subject")}>{c.subject}</span>
                    <span {...cn("meta")}>
                      <span {...cn(":pill")}>{c.hash}</span>
                      {c.author} · {c.date}
                    </span>
                  </div>
                ))}
              </div>

              <div {...cn("col")}>
                <h3 {...cn("colhead")}>{t("push.files")}</h3>
                {files.map((f) => (
                  <div key={f.path} {...cn("file")}>
                    <span {...cn("path")}>{f.path}</span>
                    {f.binary ? (
                      <span {...cn("meta")}>bin</span>
                    ) : (
                      <>
                        <span {...cn("plus")}>+{f.added}</span>
                        <span {...cn("minus")}>−{f.deleted}</span>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {/* Way out on the left, the act on the right — the same order as
            everywhere else here. */}
        <div {...cn("actions")}>
          <button {...cn(":btn", ":ghost")} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            {...cn(":btn", ":primary")}
            disabled={working || diverged || !incoming?.commits.length}
            onClick={() => void pull()}
          >
            <ArrowDown size={14} strokeWidth={2} />
            {working ? t("pull.pulling") : t("pull.pull")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
