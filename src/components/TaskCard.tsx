import {
  Bug,
  CircleCheck,
  CircleDot,
  Flag,
  Clock,
  Copy,
  MessageCircleQuestion,
  Play,
  Sparkles,
  Trash2,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import ContextMenu, { type ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import type { Task, TaskState } from "../tasks";
import styles from "./TaskCard.module.scss";
import { useT } from "../i18n";

const cn = getClassName(styles);

const LABEL: Record<TaskState, string> = {
  en_attente: "tasks.waiting",
  cadrage: "tasks.toFrame",
  en_cours: "tasks.running",
  a_valider: "tasks.toCheck",
  terminee: "tasks.done",
  echouee: "tasks.failed",
  bloquee: "tasks.toDiscuss",
};

/**
 * A stable colour per domain, drawn from its name.
 *
 * One more label to **read** isn't worth much; a colour you recognise
 * **without** reading makes twelve cards decipherable at a glance (charter §7).
 * Derived from the name rather than declared: nothing to configure, nothing to
 * keep up to date, and the same domain carries the same hue everywhere —
 * including in a project whose `domains.json` you've never seen.
 *
 * Hue only: saturation and lightness come from the theme and stay low, so
 * that five labels side by side don't look like a deck of cards.
 */
function tint(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  // The hue and nothing else. Saturation and lightness are tokens, because
  // they are the part that changes with the theme: a chip that is dark with
  // pale text reads as a badge on a dark screen and as a hole on a light one.
  // Written as a custom property, the browser recomputes it on its own the
  // moment the theme attribute changes.
  return { "--h": h } as React.CSSProperties;
}

/** The closed vocabulary, in one place. Must stay aligned with `NATURES` on the
 *  Rust side — that one filters, this one only offers. */
const NATURES = ["bug", "feature", "chore"] as const;

/**
 * The nature, as an icon alone.
 *
 * Deliberately mute: the card already carries a state, areas and a title, and a
 * fourth thing to **read** would make it unreadable. The icon is recognised
 * without a word, and hovering gives the name for whoever hesitates.
 */
function NatureIcon({ nature }: { nature: string }) {
  const p = { size: 12, strokeWidth: 1.75 };
  switch (nature) {
    case "bug":
      return <Bug {...p} />;
    case "feature":
      return <Sparkles {...p} />;
    case "chore":
      return <Wrench {...p} />;
    default:
      return null;
  }
}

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
  subtasks = [],
  onOpen,
  onRun,
  onNature,
  onDelete,
  busy,
  progress,
}: {
  task: Task;
  /**
   * Its subtasks, if there are any.
   *
   * They are **not** cards — a batch of six touch-ups would become seven lines
   * to follow, which is the plan dump we forbid ourselves. But a count alone
   * (“3 of 7”) doesn't say *which one* is stuck, and that's precisely what you
   * came for. So they live **inside** the card, one line each, small.
   * ligne chacune, en petit.
   */
  subtasks?: Task[];
  onOpen: () => void;
  onRun: () => void;
  /** Correcting the nature: the agent guesses, the human settles. */
  onNature: (nature: string) => void;
  /** Remove the task. Absent = not offered (a running task). */
  onDelete?: () => void;
  /** A task is already running: we don't offer to start another. */
  busy: boolean;
  /**
   * “3 of 7” when the task has subtasks. **Derived from what is closed, never
   * self-declared** — it's an orientation, not a score.
   */
  progress?: string | null;
}) {
  const t = useT();
  const remaining = task.checks.filter((c) => !c.done).length;

  /**
   * The card's menu: what you do **without opening the record**.
   *
   * The nature first, because it's the most frequent gesture — the agent
   * guesses it at creation and you correct it with a click. Ticking the nature
   * already set removes it: that's the only way back to “unclassified” without
   * inventing a “none” entry.
   *
   * The domain isn't there: N areas don't fit in a flat menu, its place is the
   * record.
   */
  const menu: ContextMenuItem[] = [
    ...NATURES.map((n) => ({
      // The nature itself stays in the code's vocabulary — `bug` is `bug` in
      // both languages, and it's the word the file carries.
      label: t(task.nature === n ? "taskCard.notNature" : "taskCard.markAs", {
        nature: n,
      }),
      icon: <NatureIcon nature={n} />,
      onSelect: () => onNature(task.nature === n ? "" : n),
    })),
    "separator" as const,
    {
      label: t("taskCard.copyId"),
      icon: <Copy size={12} strokeWidth={1.75} />,
      // This identifier is how you point an agent at a task.
      onSelect: () => void navigator.clipboard.writeText(task.id).catch(() => {}),
    },
    ...(onDelete
      ? ([
          "separator",
          {
            label: t("common.delete"),
            icon: <Trash2 size={12} strokeWidth={1.75} />,
            danger: true,
            onSelect: onDelete,
          },
        ] as ContextMenuItem[])
      : []),
  ];

  return (
    <ContextMenu options={menu}>
    <article {...cn("TaskCard", { state: task.state })} onClick={onOpen}>
      <div {...cn("head")}>
        <span {...cn("state", { state: task.state })}>
          <StateIcon state={task.state} />
          {t(LABEL[task.state])}
        </span>

        {task.nature && (
          <span {...cn("nature")} title={task.nature}>
            <NatureIcon nature={task.nature} />
          </span>
        )}

        {/* What the agent flagged without doing is only worth something if it
            shows: buried in the record, nobody would go looking for it. */}
        {task.notes && (
          <span {...cn("flagged")} title={task.notes}>
            <Flag size={11} strokeWidth={2} />
          </span>
        )}

        {progress && <span {...cn("progress")}>{progress}</span>}

        {task.state === "en_attente" && (
          <button
            {...cn(":icon")}
            title={t(busy ? "taskCard.busy" : "services.run")}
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

      {/* `?? []` and not out of excessive caution: a task written before this
          field, or a binary not yet rebuilt, doesn't send it — and a card that
          crashes would take the whole screen with it. */}
      {(task.domain ?? []).length > 0 && (
        <div {...cn("domains")}>
          {/* Past two, the line stops reading — and it's the sign of a task to
              split anyway, for good reasons this time. We show the first two
              and a count. */}
          {task.domain.slice(0, 2).map((d) => (
            <span key={d} {...cn("domain")} style={tint(d)}>
              {d}
            </span>
          ))}
          {task.domain.length > 2 && (
            <span {...cn("domain", "more")}>+{task.domain.length - 2}</span>
          )}
        </div>
      )}

      <div {...cn("title")}>{task.title}</div>

      {subtasks.length > 0 && (
        <div {...cn("kids")}>
          {/* Six are enough to see where it's stuck; past that, the card becomes
              the list it was supposed to summarise. */}
          {subtasks.slice(0, 6).map((k) => (
            <div key={k.id} {...cn("kid", { state: k.state })}>
              <span {...cn("kidIcon")}>
                <StateIcon state={k.state} />
              </span>
              <span {...cn("kidTitle")}>{k.title}</span>
            </div>
          ))}
          {subtasks.length > 6 && (
            <div {...cn("kid", "kidMore")}>
              {t("taskCard.moreKids", { n: subtasks.length - 6 })}
            </div>
          )}
        </div>
      )}

      {task.state === "a_valider" && task.checks.length > 0 && (
        <div {...cn("checks")}>
          {remaining > 0
            ? t(remaining > 1 ? "taskCard.checksLeft" : "taskCard.checkLeft", {
                count: remaining,
              })
            : t("taskCard.allChecked")}
        </div>
      )}
    </article>
    </ContextMenu>
  );
}
