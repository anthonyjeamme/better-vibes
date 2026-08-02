import { ListTodo } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import StatusDot, { type Status } from "./StatusDot";
import type { Task } from "../tasks";
import styles from "./TaskList.module.scss";

const cn = getClassName(styles);

/** What a state means at a glance, and how urgently it presses. */
const STATES: Record<Task["state"], [rank: number, dot: Status, key: string]> =
  {
    // “To discuss” first: it's the only state where someone is waiting for an
    // answer from you to be able to carry on.
    bloquee: [0, "err", "tasks.toDiscuss"],
    a_valider: [1, "wait", "tasks.toCheck"],
    en_cours: [2, "wait", "tasks.running"],
    en_attente: [3, "off", "tasks.waiting"],
    echouee: [4, "err", "tasks.failed"],
    terminee: [5, "on", "tasks.done"],
  };

const isClosed = (t: Task) => t.state === "terminee" || t.state === "echouee";

/** The day of a `2026-08-01T14:32:05` timestamp. */
const day = (stamp: string) => stamp.slice(0, 10);

/**
 * The tasks, one line each.
 *
 * **A list, not a dashboard.** No counter, no total: charter §4 forbids
 * measuring activity, and a number of tasks is one. What we show are *things* —
 * and you can go and open them.
 *
 * The day's closed ones stay at the bottom, faded. It's literally the charter's
 * day journal: “the journal isn't a separate view, it's the bottom of the
 * list”. A ticked box gives nothing; seeing what left the list does. Those from
 * earlier days are gone — they have already been seen.
 */
export default function TaskList({
  tasks,
  onOpen,
}: {
  tasks: Task[];
  onOpen: (id: string) => void;
}) {
  const t = useT();
  const today = day(new Date().toISOString());

  // Subtasks aren't lines: their progress is carried by their parent, or one
  // single overhaul would fill the column on its own.
  const top = tasks.filter((t) => !t.parent);
  const open = top
    .filter((t) => !isClosed(t))
    .sort(
      (a, b) =>
        STATES[a.state][0] - STATES[b.state][0] ||
        b.updated.localeCompare(a.updated)
    );
  const done = top
    .filter((t) => isClosed(t) && day(t.updated) === today)
    .sort((a, b) => b.updated.localeCompare(a.updated));

  const progress = (t: Task) => {
    const kids = tasks.filter((k) => k.parent === t.id);
    if (kids.length === 0) return null;
    const ok = kids.filter(
      (k) => k.state === "terminee" || k.state === "a_valider"
    ).length;
    return `${ok}/${kids.length}`;
  };

  const line = (task: Task, closed = false) => {
    const [, dot, key] = STATES[task.state];
    const n = progress(task);
    return (
      <button
        key={task.id}
        {...cn("task", { closed })}
        title={`${t(key)}${n ? ` · ${n}` : ""}`}
        onClick={() => onOpen(task.id)}
      >
        <StatusDot status={dot} />
        <span {...cn("title")}>{task.title}</span>
        {n && <span {...cn("progress")}>{n}</span>}
      </button>
    );
  };

  return (
    <div {...cn(":panel", "TaskList")}>
      <div {...cn(":panel-title")}>
        <ListTodo size={12} strokeWidth={1.75} />
        {t("tasks.title")}
      </div>

      {open.length === 0 && done.length === 0 && (
        <p {...cn(":panel-note")}>{t("tasks.none")}</p>
      )}

      <div {...cn("lines")}>
        {open.map((t) => line(t))}
        {/* What left the list today, below and faded. */}
        {done.length > 0 && <div {...cn("sep")} />}
        {done.map((t) => line(t, true))}
      </div>
    </div>
  );
}
