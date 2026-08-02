import { useEffect, useRef, useState } from "react";
import { Check, GitCommitHorizontal, Play, Send } from "lucide-react";
import getClassName from "../lib/classname";
import { stream, useAcpStream } from "../store/acpStream";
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
    void stream.prompt(text, { steering: true }).catch(() => {});
  };

  return (
    <Modal title={task.title} subtitle={`mis à jour ${task.updated}`} onClose={onClose}>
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
                placeholder="Steer the agent — your message joins the running turn."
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

        {task.result && (
          <section>
            <h3 {...cn("section")}>Result</h3>
            <p {...cn("body")}>{task.result}</p>
          </section>
        )}

        {/* Entre ce qui a été fait et ce qui reste à vérifier : ce qui a été
            **vu sans être fait**. C'est le seul endroit où ça survit. */}
        {task.notes && (
          <section>
            <h3 {...cn("section")}>Worth flagging</h3>
            <p {...cn("body")}>{task.notes}</p>
          </section>
        )}

        {task.checks.length > 0 && (
          <section>
            <h3 {...cn("section")}>To check</h3>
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
            clos par <code>{task.commit}</code>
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
                  ? `${remaining} vérification(s) non cochée(s)`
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
