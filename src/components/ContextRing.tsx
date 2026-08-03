import { Layers } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import type { Usage } from "../store/acpStream";
import styles from "./ContextRing.module.scss";

const cn = getClassName(styles);

/** Past this, the agent is close to compacting on its own. See below. */
const HIGH = 0.8;

const SIZE = 15;
const R = 5.5;
const C = 2 * Math.PI * R;

/**
 * How full the conversation's context is.
 *
 * **A situation, not a measurement** — the same distinction the plan quota
 * rests on. Cost says what has been spent and stays in its modal, because a
 * running total shown permanently becomes a score (§4). This says something
 * else, and something you ask yourself while working: *is there room left in
 * this conversation?* When there isn't, the agent compacts — it rewrites what
 * it remembers, and the thread stops being the thread you started. Knowing it
 * is about to happen is what lets you finish a thought first, or open a fresh
 * column deliberately rather than discover it afterwards.
 *
 * A ring rather than a number, and no number beside it: the answer is “plenty”,
 * “getting there” or “nearly full”, and a shape says that at a glance where
 * `142k / 200k` has to be read and divided. The exact figures are one hover
 * away, for the once in a hundred times they matter.
 *
 * **It is always drawn, empty when nothing is known.** It used to disappear,
 * and a thing that isn't there reads as broken where an empty ring reads as
 * “nothing yet”. Same rule as the service natures: an empty one keeps its
 * button, switched off, so its place never moves.
 *
 * And nothing is known more often than you'd think. The adapter only announces
 * occupancy **during a turn**; on a fresh session it can't even ask — the
 * control request isn't serviced before the first prompt. Asking ourselves
 * would mean running a turn, which costs tokens and writes into the thread, to
 * fill in a gauge. Not a trade we make on opening a window.
 *
 * **It is also where you act on it.** Compacting is the answer to the question
 * the ring asks, so it lives on the ring rather than three surfaces away.
 *
 * Two gestures, and they aren't the same kind of thing. A **plain click** opens
 * a menu, like every other choice here — that's the one that teaches, and the
 * only one a newcomer will find. **Ctrl+click** fires it straight away, for
 * whoever already knows: an accelerator can be invisible, an affordance can't.
 * The order matters — a modifier alone would have been a feature that doesn't
 * exist, on top of one that rewrites what the agent remembers.
 *
 * **One colour step, at eighty percent.** Everywhere else this application
 * refuses to invent a threshold — the plan gauge takes its alert from the
 * service, because the service is the one that knows. Here nobody else knows:
 * a context filling and then compacting is a mechanical fact we observe
 * ourselves, and the only moment it becomes a human matter is shortly before
 * it happens.
 */
export default function ContextRing({
  usage,
  onCompact,
}: {
  usage: Usage;
  /** Absent when the agent hasn't announced `/compact`, or when it's busy. */
  onCompact?: () => void;
}) {
  const t = useT();
  const { used = 0, size = 0 } = usage;

  const items: ContextMenuItem[] = onCompact
    ? [
        {
          label: t("context.compact"),
          icon: <Layers size={12} strokeWidth={1.75} />,
          onSelect: onCompact,
        },
      ]
    : [];
  const { open, portal } = useContextMenu(items, { anchor: true });

  const known = size > 0 && used > 0;
  const part = known ? Math.min(1, used / size) : 0;
  const k = (n: number) => `${Math.round(n / 1000)}k`;

  return (
    <>
    <button
      {...cn("ContextRing", {
        high: known && part >= HIGH,
        unknown: !known,
        live: !!onCompact,
      })}
      disabled={!onCompact}
      onClick={(e) => {
        // The accelerator. `metaKey` too, so the gesture is the same on a Mac.
        if (e.ctrlKey || e.metaKey) return onCompact?.();
        open(e);
      }}
      onContextMenu={open}
      title={
        (known
          ? t("context.title", {
              used: k(used),
              size: k(size),
              percent: Math.round(part * 100),
            })
          : t("context.unknown")) + (onCompact ? ` · ${t("context.compactHint")}` : "")
      }
    >
      <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
        {/* The whole window, so the part read is a part of something. */}
        <circle {...cn("track")} cx={SIZE / 2} cy={SIZE / 2} r={R} />
        {/* Started at twelve o'clock and turning clockwise: a gauge that began
            at three would be read as a shape rather than as a proportion. */}
        <circle
          {...cn("fill")}
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={R}
          strokeDasharray={`${part * C} ${C}`}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
        />
      </svg>
    </button>
    {portal}
    </>
  );
}
