import { useState } from "react";
import { ChevronRight, FileText, GitCommitHorizontal } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { streamOf } from "../store/agentStream";
import { openDoc } from "../store/openDoc";
import { useThreadRows } from "../lib/threadGit";
import styles from "./ThreadFiles.module.scss";

const cn = getClassName(styles);

/**
 * **Ce que ce fil a touché, et où chaque fichier en est depuis le dernier push.**
 *
 * Le calcul vit dans `lib/threadGit` — partagé avec la carte de la grille et
 * l'avertissement à la fermeture, pour que les trois comptent pareil.
 *
 * Ce qui change sans outil d'édition — un formateur, un générateur, un
 * sous-agent — n'est pas là. Voir `written`.
 */
export default function ThreadFiles({
  projectId,
  thread,
}: {
  projectId: string;
  thread: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { wrote, rows } = useThreadRows(projectId, thread);

  if (wrote.length === 0) return null;

  const dirty = rows.filter((r) => r.state === "dirty");
  const committed = rows.filter((r) => r.state === "committed");
  const pushed = rows.filter((r) => r.state === "pushed").length;
  const commits = new Set(committed.flatMap((r) => r.commits.map((c) => c.hash)));

  // Les vivants d'abord : ce qui n'est pas commité est ce qui demande un geste.
  const shown = [...dirty, ...committed];

  /* **Demander au fil de commiter, pas commiter à sa place.** Lui seul sait
     découper son travail en commits qui ont un sens et les nommer ; on lui
     donne la liste exacte pour qu'il n'emporte rien d'un autre fil. Le message
     part comme si on l'avait tapé — en file si un tour tourne. */
  const askCommit = () => {
    const list = dirty.map((r) => `- ${r.path}`).join("\n");
    void streamOf(thread)
      .prompt(t("threadFiles.commitPrompt", { list }))
      .catch(() => {});
  };

  return (
    <div {...cn("ThreadFiles", { open })}>
      <div {...cn("bar")}>
      <button {...cn("head")} onClick={() => setOpen((o) => !o)}>
        <ChevronRight size={11} strokeWidth={2.25} {...cn(":chevron", { ":open": open })} />
        <FileText size={12} strokeWidth={1.75} />
        <span>{t("threadFiles.count", { count: wrote.length })}</span>
        {dirty.length > 0 && (
          <span {...cn("pill", "dirty")}>
            {t("threadFiles.dirty", { count: dirty.length })}
          </span>
        )}
        {commits.size > 0 && (
          <span {...cn("pill", "committed")}>
            {t("threadFiles.unpushed", { count: commits.size })}
          </span>
        )}
        {dirty.length === 0 && commits.size === 0 && rows.length > 0 && (
          <span {...cn("pill")}>{t("threadFiles.allPushed")}</span>
        )}
      </button>
      {dirty.length > 0 && (
        <button {...cn(":btn", ":sm", ":ghost", "commitAsk")} onClick={askCommit}>
          <GitCommitHorizontal size={12} strokeWidth={1.75} />
          {t("threadFiles.commit")}
        </button>
      )}
      </div>

      {open && (
        <ul {...cn("list")}>
          {shown.map((r) => (
            <li key={r.path} {...cn("row")}>
              <span {...cn("dot", r.state)} title={t(`threadFiles.state_${r.state}`)} />
              <button {...cn("path")} title={r.path} onClick={() => openDoc(r.path)}>
                {r.path}
              </button>
              {r.commits.map((c) => (
                <span key={c.hash} {...cn("commit")} title={c.subject}>
                  <GitCommitHorizontal size={11} strokeWidth={1.75} />
                  {c.hash}
                </span>
              ))}
            </li>
          ))}
          {pushed > 0 && (
            <li {...cn("row", "faint")}>{t("threadFiles.pushedCount", { count: pushed })}</li>
          )}
        </ul>
      )}
    </div>
  );
}
