import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, FileText, GitCommitHorizontal } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { streamOf, written } from "../store/acpStream";
import { openDoc } from "../store/openDoc";
import type { Repo } from "./CommitConfirm";
import styles from "./ThreadFiles.module.scss";

const cn = getClassName(styles);

interface Commit {
  hash: string;
  subject: string;
}
interface Pending {
  commits: Commit[];
  /** Hash court → chemins, relatifs au dépôt. */
  touches: Record<string, string[]>;
}

type State = "dirty" | "committed" | "pushed";

interface Row {
  /** Relatif à la racine du projet, en `/` — ce qu'`openDoc` attend. */
  path: string;
  state: State;
  /** Les commits non poussés qui portent ce fichier. */
  commits: Commit[];
}

/**
 * Le chemin que l'agent nomme et celui que git nomme, rapprochés **par la
 * fin** : l'agent rend un chemin absolu dont la tête varie (`C:\…`, `/c/…`),
 * git un chemin relatif au dépôt. Même règle que `samePath` dans l'atelier.
 */
const samePath = (abs: string, rel: string) => {
  const a = abs.replace(/\\/g, "/").toLowerCase();
  const b = rel.replace(/\\/g, "/").toLowerCase();
  return a === b || a.endsWith(`/${b}`);
};

const join = (repo: string, p: string) => (repo ? `${repo}/${p}` : p);

/**
 * **Ce que ce fil a touché, et où chaque fichier en est depuis le dernier push.**
 *
 * La liste vient du fil (`written` : les fichiers que ses outils d'édition ont
 * écrits), l'état vient de git — modifié, commité sans être poussé, ou parti.
 * Rien n'est tenu à part : on relit les deux à chaque fin de tour et quand on
 * déplie.
 *
 * **Un commit est rattaché au fil par ses fichiers**, pas par qui l'a lancé :
 * le déroulé ne garde pas la sortie des commandes, donc pas le hash qu'un
 * `git commit` a imprimé. Deux fils qui touchent le même fichier verront donc
 * le même commit. C'est une approximation, et elle se lit comme telle : le
 * commit est montré sous le fichier, pas revendiqué par le fil.
 *
 * Ce qui change sans outil d'édition — un formateur, un générateur, un
 * sous-agent — n'est pas là. Voir `written`.
 */
export default function ThreadFiles({
  projectId,
  thread,
  turnSeq,
}: {
  projectId: string;
  thread: string;
  /** Relire à chaque fin de tour : c'est là que les fichiers bougent. */
  turnSeq: number;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  // `written` lit le déroulé du fil ; le tour qui finit est le moment où il a
  // changé, d'où la dépendance à `turnSeq` plutôt qu'aux entrées.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wrote = useMemo(() => written(thread), [thread, turnSeq]);

  const read = useCallback(async () => {
    if (wrote.length === 0) return setRows([]);
    const repos = await invoke<Repo[]>("git_repos", { projectId }).catch(
      () => [] as Repo[]
    );
    const pending = await Promise.all(
      repos.map((r) =>
        r.ahead || r.unpublished
          ? invoke<Pending>("git_pending", { projectId, repo: r.path }).catch(
              () => null
            )
          : Promise.resolve(null)
      )
    );

    const out: Row[] = wrote.map((abs) => {
      for (const r of repos) {
        const hit = r.changes.find((c) => samePath(abs, join(r.path, c.path)));
        if (hit) return { path: join(r.path, hit.path), state: "dirty", commits: [] };
      }
      for (let i = 0; i < repos.length; i++) {
        const p = pending[i];
        if (!p) continue;
        const r = repos[i];
        let rel = "";
        const commits = p.commits.filter((c) =>
          Object.entries(p.touches).some(
            ([h, paths]) =>
              (c.hash.startsWith(h) || h.startsWith(c.hash)) &&
              paths.some((x) => {
                const ok = samePath(abs, join(r.path, x));
                if (ok) rel = join(r.path, x);
                return ok;
              })
          )
        );
        if (commits.length) return { path: rel, state: "committed", commits };
      }
      return { path: abs, state: "pushed", commits: [] };
    });
    setRows(out);
  }, [projectId, wrote]);

  useEffect(() => {
    void read();
  }, [read]);

  // Un commit fait à la main dans un terminal ne finit aucun tour ici : on
  // relit aussi au retour dans la fenêtre.
  useEffect(() => {
    const again = () => void read();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [read]);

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
