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
 * A task's arbitration screen.
 *
 * What there is to check is a **tickable list**, never a paragraph. And when
 * the task is running, its transcript is here — no need to switch to the
 * conversation to know what's happening.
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
    // `steer`, not `prompt`: the field promised to join the running turn, and
    // it actually queued a second turn behind it. See `acp_steer`.
    void stream.steer(text).catch(() => {});
  };

  return (
    <Modal title={task.title} subtitle={t("taskDetail.updated", { when: task.updated })} onClose={onClose}>
      <div {...cn("TaskDetail")}>
        {task.request !== task.title && (
          <section>
            <h3 {...cn("section")}>{t("taskDetail.request")}</h3>
            <p {...cn("body")}>{task.request}</p>
          </section>
        )}

        {running && (
          <section>
            <h3 {...cn("section")}>{t("taskDetail.transcript")}</h3>
            <div {...cn("live")} ref={scroller}>
              {live.length === 0 ? (
                <p {...cn("waiting")}>{t("taskDetail.starting")}</p>
              ) : (
                <Stream
                  entries={live}
                  projectId={projectId}
                  live
                  since={s.busySince}
                />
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

        {/* The three movements of the report, and they don't resemble each
            other: one says what happened, another warns, the third asks for a
            gesture. Three natures of information, three treatments — a stack of
            identical paragraphs forces you to read everything to know which is
            which. */}
        {task.result && (
          <section {...cn("part", "done")}>
            <h3 {...cn("partHead")}>
              <Check size={12} strokeWidth={2.5} />
              {t("taskDetail.done")}
            </h3>
            {/* Markdown: the agent writes lists, paths, `code`. Rendered as
                plain text, all of that became a slab. */}
            <div {...cn("prose")}>
              <Markdown projectId={projectId}>{task.result}</Markdown>
            </div>
          </section>
        )}

        {task.notes && (
          <section {...cn("part", "flag")}>
            <h3 {...cn("partHead")}>
              <Flag size={12} strokeWidth={2.25} />
              {t("taskDetail.seen")}
            </h3>
            <div {...cn("prose")}>
              <Markdown projectId={projectId}>{task.notes}</Markdown>
            </div>
          </section>
        )}

        {task.checks.length > 0 && (
          <section {...cn("part", "todo")}>
            <h3 {...cn("partHead")}>
              <ListChecks size={12} strokeWidth={2} />
              {t("taskDetail.toCheck")}
              {remaining > 0 && (
                <span {...cn("left")}>{t("taskDetail.left", { count: remaining })}</span>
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
            {t("taskDetail.closedBy")} <code>{task.commit}</code>
          </div>
        )}

        <div {...cn("actions")}>
          {task.state === "en_attente" && (
            <button {...cn(":btn", ":primary")} disabled={busy} onClick={onRun}>
              <Play size={13} strokeWidth={1.75} />
              {t("services.run")}
            </button>
          )}
          {task.state === "a_valider" && (
            <button
              {...cn(":btn", ":primary")}
              onClick={onDone}
              title={
                remaining > 0
                  ? t("taskDetail.notTicked", { count: remaining })
                  : undefined
              }
            >
              <Check size={13} strokeWidth={2} />
              {t("commit.title")}
            </button>
          )}
          <button {...cn(":btn", ":ghost")} onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
