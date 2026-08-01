import {
  CircleCheck,
  CircleDot,
  Clock,
  MessageCircleQuestion,
  Play,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import type { Task, TaskState } from "../tasks";
import styles from "./TaskCard.module.scss";

const cn = getClassName(styles);

const LABEL: Record<TaskState, string> = {
  en_attente: "en attente",
  en_cours: "en cours",
  a_valider: "to approve",
  terminee: "done",
  echouee: "failed",
  bloquee: "to discuss",
};

function StateIcon({ state }: { state: TaskState }) {
  const size = 13;
  const w = 1.75;
  switch (state) {
    case "en_cours":
      return <CircleDot size={size} strokeWidth={w} />;
    case "a_valider":
      return <TriangleAlert size={size} strokeWidth={w} />;
    case "terminee":
      return <CircleCheck size={size} strokeWidth={w} />;
    case "echouee":
      return <TriangleAlert size={size} strokeWidth={w} />;
    case "bloquee":
      return <MessageCircleQuestion size={size} strokeWidth={w} />;
    default:
      return <Clock size={size} strokeWidth={w} />;
  }
}

export default function TaskCard({
  task,
  onOpen,
  onRun,
  busy,
  progress,
}: {
  task: Task;
  onOpen: () => void;
  onRun: () => void;
  /** Une tâche tourne déjà : on ne propose pas d'en lancer une autre. */
  busy: boolean;
  /**
   * « 3 sur 7 » quand la tâche a des sous-tâches. **Déduit de ce qui est clos,
   * jamais auto-déclaré** — c'est une orientation, pas un score.
   */
  progress?: string | null;
}) {
  const remaining = task.checks.filter((c) => !c.done).length;

  return (
    <article {...cn("TaskCard", { state: task.state })} onClick={onOpen}>
      <div {...cn("head")}>
        <span {...cn("state", { state: task.state })}>
          <StateIcon state={task.state} />
          {LABEL[task.state]}
        </span>

        {progress && <span {...cn("progress")}>{progress}</span>}

        {task.state === "en_attente" && (
          <button
            {...cn(":icon")}
            title={busy ? "A task is already running" : "Run"}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onRun();
            }}
          >
            <Play size={13} strokeWidth={1.75} />
          </button>
        )}
      </div>

      <div {...cn("title")}>{task.title}</div>

      {task.state === "a_valider" && task.checks.length > 0 && (
        <div {...cn("checks")}>
          {remaining > 0
            ? `${remaining} check${remaining > 1 ? "s" : ""} left`
            : "tout est coché"}
        </div>
      )}
    </article>
  );
}
