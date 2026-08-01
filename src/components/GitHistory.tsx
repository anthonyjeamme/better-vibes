import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronLeft, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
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
 * L'historique d'un dépôt, et le contenu d'un commit.
 *
 * C'est ce qui rend la clôture d'une tâche réellement consultable : un hash
 * ne sert à rien si on ne peut pas rouvrir ce qu'il contient.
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
            {commits === null && <p {...cn("meta")}>Reading history…</p>}
            {commits?.length === 0 && (
              <p {...cn("meta")}>No commits in this repository.</p>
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
              History
            </button>

            <pre {...cn("diff")}>{diff || "Lecture du diff…"}</pre>

            {diff && (
              <AskPanel
                projectId={projectId}
                what={`commit ${open.hash} de ${repo.name}`}
                context={diff.slice(0, 12000)}
                placeholder="Why this change? What does it break?"
              />
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
