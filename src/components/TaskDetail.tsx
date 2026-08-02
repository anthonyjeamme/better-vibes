import { useEffect, useRef, useState } from "react";
import {
  Check,
  Flag,
  GitCommitHorizontal,
  ListChecks,
  Play,
  Send,
} from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { stream, useAcpStream } from "../store/acpStream";
import { Markdown } from "./Markdown";
import Modal from "./Modal";
import Stream from "./Stream";
import type { Task } from "../tasks";
import styles from "./TaskDetail.module.scss";

const cn = getClassName(styles);

/**
 * Écran d'arbitrage d'une tâche.
 *
 * Ce qu'il y a à vérifier est une **liste cochable**, jamais un paragraphe.
 * Et quand la tâche tourne, son déroulé est ici — pas besoin de basculer sur
 * la conversation pour savoir ce qui se passe.
 */
export default function TaskDetail({
  task,
  projectId,
  busy,
  onClose,
  onRun,
  onToggle,
  onDone,
}: {
  task: Task;
  projectId: string;
  busy: boolean;
  onClose: () => void;
  onRun: () => void;
  onToggle: (index: number, done: boolean) => void;
  onDone: () => void;
}) {
  const t = useT();
  const s = useAcpStream();
  const [steer, setSteer] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const running = task.state === "en_cours";
  const live = running ? s.entries.slice(s.turnStart) : [];
  const remaining = task.checks.filter((c) => !c.done).length;

  useEffect(() => {
    if (running) scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [live.length, running]);

  const intervene = () => {
    const text = steer.trim();
    if (!text) return;
    setSteer("");
    // `steer`, pas `prompt` : le champ promettait de rejoindre le tour en
    // cours, et il empilait en fait un second tour derrière. Voir `acp_steer`.
    void stream.steer(text).catch(() => {});
  };

  return (
    <Modal title={task.title} subtitle={`updated ${task.updated}`} onClose={onClose}>
      <div {...cn("TaskDetail")}>
        {task.request !== task.title && (
          <section>
            <h3 {...cn("section")}>Request</h3>
            <p {...cn("body")}>{task.request}</p>
          </section>
        )}

        {running && (
          <section>
            <h3 {...cn("section")}>Transcript</h3>
            <div {...cn("live")} ref={scroller}>
              {live.length === 0 ? (
                <p {...cn("waiting")}>Agent starting…</p>
              ) : (
                <Stream entries={live} projectId={projectId} />
              )}
            </div>

            <div {...cn("steer")}>
              <textarea
                value={steer}
                placeholder={t("taskDetail.steer")}
                onChange={(e) => setSteer(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    intervene();
                  }
                }}
              />
              <button
                {...cn(":btn", ":sm", ":primary")}
                disabled={!steer.trim()}
                onClick={intervene}
              >
                <Send size={13} strokeWidth={1.75} />
              </button>
            </div>
          </section>
        )}

        {/* Les trois temps du compte rendu, et ils ne se ressemblent pas :
            l'un dit ce qui s'est passé, l'autre alerte, le troisième demande
            un geste. Trois natures d'information, trois traitements — un
            empilement de paragraphes identiques oblige à tout lire pour
            savoir lequel est lequel. */}
        {task.result && (
          <section {...cn("part", "done")}>
            <h3 {...cn("partHead")}>
              <Check size={12} strokeWidth={2.5} />
              What was done
            </h3>
            {/* Markdown : l'agent écrit des listes, des chemins, du `code`.
                Rendu en texte brut, tout ça devenait un pavé. */}
            <div {...cn("prose")}>
              <Markdown>{task.result}</Markdown>
            </div>
          </section>
        )}

        {task.notes && (
          <section {...cn("part", "flag")}>
            <h3 {...cn("partHead")}>
              <Flag size={12} strokeWidth={2.25} />
              Seen, not done
            </h3>
            <div {...cn("prose")}>
              <Markdown>{task.notes}</Markdown>
            </div>
          </section>
        )}

        {task.checks.length > 0 && (
          <section {...cn("part", "todo")}>
            <h3 {...cn("partHead")}>
              <ListChecks size={12} strokeWidth={2} />
              To check yourself
              {remaining > 0 && (
                <span {...cn("left")}>{remaining} left</span>
              )}
            </h3>
            <ul {...cn("checks")}>
              {task.checks.map((c, i) => (
                <li key={i}>
                  <label {...cn("check", { done: c.done })}>
                    <input
                      type="checkbox"
                      checked={c.done}
                      onChange={(e) => onToggle(i, e.target.checked)}
                    />
                    <span>{c.text}</span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        )}

        {task.commit && (
          <div {...cn("commit")}>
            <GitCommitHorizontal size={13} strokeWidth={1.75} />
            closed by <code>{task.commit}</code>
          </div>
        )}

        <div {...cn("actions")}>
          {task.state === "en_attente" && (
            <button {...cn(":btn", ":primary")} disabled={busy} onClick={onRun}>
              <Play size={13} strokeWidth={1.75} />
              Run
            </button>
          )}
          {task.state === "a_valider" && (
            <button
              {...cn(":btn", ":primary")}
              onClick={onDone}
              title={
                remaining > 0
                  ? `${remaining} check(s) not ticked`
                  : undefined
              }
            >
              <Check size={13} strokeWidth={2} />
              Approve and commit
            </button>
          )}
          <button {...cn(":btn", ":ghost")} onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
