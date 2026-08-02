import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronLeft, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import AskPanel from "./AskPanel";
import Modal from "./Modal";
import type { Repo } from "./CommitConfirm";
import styles from "./GitHistory.module.scss";

const cn = getClassName(styles);

interface Commit {
  hash: string;
  date: string;
  author: string;
  subject: string;
}

/**
 * A repository's history, and the contents of a commit.
 *
 * This is what makes closing a task genuinely consultable: a hash is useless
 * if you can't reopen what it holds.
 */
export default function GitHistory({
  repo,
  projectId,
  onClose,
}: {
  repo: Repo;
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [open, setOpen] = useState<Commit | null>(null);
  const [diff, setDiff] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke<Commit[]>("git_log", { projectId, repo: repo.path, limit: 40 })
      .then(setCommits)
      .catch((e) => setError(String(e)));
  }, [projectId, repo.path]);

  const show = async (c: Commit) => {
    setOpen(c);
    setDiff("");
    try {
      setDiff(
        await invoke<string>("git_show", {
          projectId,
          repo: repo.path,
          hash: c.hash,
        })
      );
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <Modal
      title={open ? open.subject : repo.name}
      subtitle={open ? `${open.hash} · ${open.author} · ${open.date}` : `branche ${repo.branch}`}
      onClose={onClose}
    >
      <div {...cn("GitHistory")}>
        {error && (
          <div {...cn("error")}>
            <TriangleAlert size={13} strokeWidth={1.75} />
            <span>{error}</span>
          </div>
        )}

        {!open && (
          <div {...cn("list")}>
            {commits === null && <p {...cn("meta")}>{t("git.reading")}</p>}
            {commits?.length === 0 && (
              <p {...cn("meta")}>{t("git.noCommits")}</p>
            )}
            {commits?.map((c) => (
              <button key={c.hash} {...cn("commit")} onClick={() => void show(c)}>
                <span {...cn("subject")}>{c.subject}</span>
                <span {...cn("line")}>
                  <span {...cn(":pill")}>{c.hash}</span>
                  <span {...cn("meta")}>
                    {c.author} · {c.date}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}

        {open && (
          <>
            <button {...cn(":btn", ":sm", ":ghost", "back")} onClick={() => setOpen(null)}>
              <ChevronLeft size={13} strokeWidth={2} />
              {t("git.backToHistory")}
            </button>

            <pre {...cn("diff")}>{diff || t("git.readingDiff")}</pre>

            {diff && (
              <AskPanel
                projectId={projectId}
                what={t("git.commitOf", { hash: open.hash, repo: repo.name })}
                context={diff.slice(0, 12000)}
                placeholder={t("git.whyHint")}
              />
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
