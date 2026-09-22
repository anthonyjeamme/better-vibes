import { Blocks, Check, Compass, Layers, Lock, LockOpen } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import type { Usage } from "../store/acpStream";
import styles from "./ContextRing.module.scss";

const cn = getClassName(styles);

/** `1.2M`, `142k`, `↓`. Orders of magnitude — nobody reads a token count. */
const k = (n: number) => {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
};

/** `$0.42` below ten dollars, `$14` above: the cents stop meaning anything. */
const money = (v: number) => (v < 10 ? `$${v.toFixed(2)}` : `$${Math.round(v)}`);

/**
 * The conversation, in three lines and no more.
 *
 * Every one of them is **reported or summed**, never estimated: the occupancy
 * and the cost come from the agent, the cache share is the turn tallies added
 * up on our side. A line whose number we don't have simply isn't drawn — an
 * empty row would look like a zero.
 */
function Facts({ usage }: { usage: Usage }) {
  const t = useT();
  const { used = 0, size = 0, cost, input = 0, cacheRead = 0, cacheWrite = 0 } = usage;
  const inputAll = input + cacheRead + cacheWrite;

  return (
    <div {...cn("facts")}>
      {size > 0 && used > 0 && (
        <div {...cn("fact")}>
          <span {...cn("factName")}>{t("context.fill")}</span>
          <span {...cn("factValue")}>
            {k(used)} / {k(size)}
            <span {...cn("factPct")}>{Math.round((used / size) * 100)} %</span>
          </span>
        </div>
      )}

      {inputAll > 0 && (
        <div {...cn("fact")}>
          <span {...cn("factName")}>{t("context.cache")}</span>
          <span {...cn("factValue")}>
            {k(inputAll)} {t("context.inTokens")}
            <span {...cn("factPct", "good")}>
              {Math.round((cacheRead / inputAll) * 100)} %
            </span>
          </span>
        </div>
      )}

      {cost !== undefined && (
        <div {...cn("fact")}>
          <span {...cn("factName")}>{t("context.cost")}</span>
          <span {...cn("factValue")}>{money(cost)}</span>
        </div>
      )}

      {/* Nothing to say yet, and saying so beats an empty box. */}
      {!used && !inputAll && cost === undefined && (
        <div {...cn("empty")}>{t("context.unknown")}</div>
      )}
    </div>
  );
}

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
 * `142k / 200k` has to be read and divided. The figures are a click away, in
 * the panel — not in a tooltip, which appears when you weren't asking and
 * can't be read at leisure.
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
 * **Le bouton ne s'éteint jamais.** Il l'a été tant que `/compact` n'était pas
 * offert — pendant un tour, donc — et c'était confondre une surface avec l'un
 * de ses actes : ce qu'on vient chercher ici c'est d'abord ce que la
 * conversation occupe et ce qu'elle a coûté, et un agent qui répond est
 * précisément le moment où ces chiffres bougent. Éteint, il emportait aussi la
 * protection du fil et le choix du cap, qui n'ont rien à voir avec le tour en
 * cours. Ce qui ne peut pas se faire maintenant ne s'affiche pas dans le menu ;
 * le menu, lui, s'ouvre toujours.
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
  keep,
  onKeep,
  onServers,
  subjects,
  subject,
  onSubject,
}: {
  usage: Usage;
  /**
   * Absent when the agent hasn't announced `/compact`, or when it's busy.
   *
   * Ça retire une entrée du menu, **pas le bouton** : voir plus haut.
   */
  onCompact?: () => void;
  /** Ce fil est-il protégé du compactage automatique ? */
  keep?: boolean;
  /** Absent quand la protection ne se règle pas d'ici. */
  onKeep?: () => void;
  /** Ouvrir les serveurs MCP du projet. Absent quand ça ne se règle pas d'ici. */
  onServers?: () => void;
  /** Les sujets déclarés du projet. Vide tant qu'on n'en a créé aucun. */
  subjects?: { id: string; name: string }[];
  /** Le sujet que ce fil suit, ou vide. */
  subject?: string;
  onSubject?: (id: string) => void;
}) {
  const t = useT();
  const { used = 0, size = 0 } = usage;

  const items: ContextMenuItem[] = [];
  if (onCompact) {
    items.push({
      label: t("context.compact"),
      icon: <Layers size={12} strokeWidth={1.75} />,
      onSelect: onCompact,
    });
  }
  /**
   * Le geste manuel d'abord, la règle permanente ensuite.
   *
   * L'un agit maintenant, l'autre décide pour toutes les fois d'après — et
   * c'est le premier qu'on vient chercher. Le second est là pour le jour où
   * l'on s'aperçoit qu'un fil n'aurait jamais dû être résumé.
   */
  if (onKeep) {
    items.push({
      label: t(keep ? "context.keepOff" : "context.keepOn"),
      icon: keep ? (
        <LockOpen size={12} strokeWidth={1.75} />
      ) : (
        <Lock size={12} strokeWidth={1.75} />
      ),
      onSelect: onKeep,
    });
  }

  /**
   * Les serveurs MCP, dans le même groupe que les deux au-dessus.
   *
   * Ce n'est pas un réglage de fil — il vaut pour le projet — et pourtant il
   * est ici. **Une liste d'outils est du contexte** : chaque serveur branché
   * écrit ses outils en tête de chaque tour, et c'est relu à chaque appel.
   * Brancher un serveur de plus est l'une des rares choses qui changent d'un
   * coup ce que l'anneau montre ; la question se pose donc exactement là où
   * l'on regarde ce que la conversation occupe.
   */
  if (onServers) {
    items.push({
      label: t("context.servers"),
      icon: <Blocks size={12} strokeWidth={1.75} />,
      onSelect: onServers,
    });
  }

  /**
   * Le cap, en dernier et derrière un trait.
   *
   * Il n'a rien à voir avec les deux au-dessus — ceux-là décident de ce qu'on
   * oublie, celui-ci de ce dont on parle — mais c'est ici qu'il se pose : c'est
   * le seul menu qui appartienne à un fil et à lui seul. Un fil se rattache
   * après coup bien plus souvent qu'il ne naît d'un sujet, et sans cette
   * entrée il n'y aurait qu'une seule manière d'obtenir un cap.
   */
  if (onSubject && subjects && subjects.length > 0) {
    items.push("separator");
    for (const s of subjects) {
      const on = subject === s.id;
      items.push({
        label: s.name,
        icon: on ? (
          <Check size={12} strokeWidth={2} />
        ) : (
          <Compass size={12} strokeWidth={1.75} />
        ),
        // Recliquer sur le cap courant le retire : le geste qui pose est celui
        // qui enlève, et il n'y a pas d'entrée « aucun » à faire vivre.
        onSelect: () => onSubject(on ? "" : s.id),
      });
    }
  }

  /**
   * What the conversation has cost so far, read before the one act offered.
   *
   * Facts on top, the verb at the bottom: you decide to compact **because of**
   * what you just read, so it has to be readable first. And the cache share is
   * here rather than only in the usage screen — that one measures a project,
   * and the question “is this thread being served from cache” is asked about
   * the thread you're in.
   */
  const { open, portal } = useContextMenu(items, {
    anchor: true,
    head: <Facts usage={usage} />,
  });

  const known = size > 0 && used > 0;
  const part = known ? Math.min(1, used / size) : 0;

  return (
    <>
    <button
      {...cn("ContextRing", {
        high: known && part >= HIGH,
        unknown: !known,
      })}
      onClick={(e) => {
        // The accelerator. `metaKey` too, so the gesture is the same on a Mac.
        // Seulement quand l'acte existe : sinon le même geste ouvre le panneau,
        // au lieu de ne rien faire du tout.
        if ((e.ctrlKey || e.metaKey) && onCompact) return onCompact();
        open(e);
      }}
      onContextMenu={open}
      // Le nom du bouton est ce qu'il montre, pas l'un des actes qu'il propose
      // parfois : il s'appelait « compacter » alors qu'il ouvre un panneau de
      // chiffres, y compris quand compacter n'y figure pas.
      aria-label={t("context.ring")}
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
