import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, ChevronRight, GitBranch, History, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useFold } from "../lib/fold";
import { useAcpStream } from "../store/acpStream";
import GitHistory from "./GitHistory";
import PushConfirm from "./PushConfirm";
import type { Repo } from "./CommitConfirm";
import styles from "./Git.module.scss";

const cn = getClassName(styles);

/**
 * Situation git du projet — dérivée, jamais stockée, donc jamais périmée.
 *
 * Le push est **global et explicite**, pas accroché à la clôture d'une tâche :
 * un commit est rattrapable, une publication ne l'est pas. Et un projet
 * contient N dépôts, donc chacun se pousse pour lui-même.
 */
export default function Git({
  projectId,
  refreshKey = 0,
}: {
  projectId: string;
  /** Incrémenté par l'atelier après un commit : l'état vient de changer. */
  refreshKey?: number;
}) {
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
   * Le dernier état connu, peint immédiatement, pendant que le vrai se calcule.
   *
   * Ce n'est pas une entorse au « dérivé, jamais stocké » : rien n'est conservé
   * au-delà du temps d'une nouvelle dérivation. Ça évite un panneau vide qui se
   * remplit deux secondes plus tard, ce qui se lit comme « il n'y a rien ».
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
   * Le panneau se tient à jour tout seul — un bouton « rafraîchir » serait
   * l'aveu qu'on ne sait pas quand l'état change.
   *
   * Trois déclencheurs : à l'ouverture, à chaque fin de tour d'agent (les
   * fichiers viennent probablement de bouger), et une veille lente pour ce
   * qu'on ne voit pas — un commit fait dans un terminal, par exemple.
   *
   * La veille s'arrête quand la fenêtre n'est pas visible : sur un projet à
   * trente dépôts, autant ne pas lancer trente `git status` dans le vide.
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

  // Une tâche vient de finir, ou on vient de commiter : l'état a changé.
  useEffect(() => {
    void reload();
  }, [turnSeq, refreshKey, reload]);


  // On ne montre que ce qui demande quelque chose : des commits à pousser, ou
  // des modifications en cours. Un dépôt propre et à jour n'a rien à dire.
  const [open, toggle] = useFold(`git:${projectId}`);

  const notable = (repos ?? []).filter(
    (r) => (r.ahead ?? 0) > 0 || r.changes.length > 0
  );

  if (repos && notable.length === 0 && !error) return null;

  return (
    <div {...cn(":panel", "Git")}>
      {/* Le titre **est** la poignée : une cible large, et rien de plus à
          viser qu'un mot qu'on lit déjà. */}
      <button {...cn(":panel-title", ":fold", { ":folded": !open })} onClick={toggle}>
        <ChevronRight
          size={11}
          strokeWidth={2.25}
          {...cn(":chevron", { open })}
        />
        <GitBranch size={12} strokeWidth={1.75} />
        Git
      </button>

      {/* Les modales restent hors du repli : replier pendant qu'on regarde un
          historique le ferait disparaître sous les doigts. */}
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
            title="View history"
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
