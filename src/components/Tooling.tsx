import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import Modal from "./Modal";
import styles from "./Consumption.module.scss";

const cn = getClassName(styles);

/**
 * The same stylesheet as consumption, deliberately.
 *
 * Two screens that measure the same tool must be read the same way — a second
 * visual language for the same kind of object would say there are two kinds,
 * and there aren't. `SessionList` already borrows it for the same reason.
 */

interface Tool {
  name: string;
  kind: string;
  calls: number;
  seeking: number;
}

interface Usage {
  tooling: { turns: number; tools: Tool[] };
}

/**
 * The families, in the order of the gesture: you look, you read, you run, you
 * write.
 *
 * **Not sorted by weight**, unlike every other list in these two screens. Here
 * the order carries the reading: the whole point is what happens *before* the
 * write, and a list that reshuffles from one project to the next can't be
 * compared with itself.
 */
const KINDS = ["search", "read", "run", "write", "agent", "other"] as const;

const LABELS: Record<string, string> = {
  search: "tooling.kindSearch",
  read: "tooling.kindRead",
  run: "tooling.kindRun",
  write: "tooling.kindWrite",
  agent: "tooling.kindAgent",
  other: "tooling.kindOther",
};

const count = (v: number) =>
  v.toLocaleString(locale() === "fr" ? "fr-FR" : "en-US");

/**
 * An average is written with one decimal: “3.4 searches per turn” says
 * something, “3.417” pretends to a precision the sample doesn't have.
 */
const per = (part: number, turns: number) =>
  turns > 0 ? (part / turns).toFixed(1).replace(".", locale() === "fr" ? "," : ".") : "—";

function Row({
  label,
  calls,
  seeking,
  of,
}: {
  label: string;
  calls: number;
  seeking: number;
  of: number;
}) {
  return (
    <div {...cn("row")}>
      <span {...cn("label")}>{label}</span>
      <span {...cn("bar")}>
        <span
          {...cn("fill")}
          style={{ width: `${of > 0 ? (calls / of) * 100 : 0}%` }}
        />
      </span>
      <span {...cn("num")}>{count(calls)}</span>
      <span {...cn("num", seeking > 0 ? "strong" : "faint")}>
        {seeking > 0 ? count(seeking) : "—"}
      </span>
    </div>
  );
}

/**
 * What the agent reached for before it knew where to write.
 *
 * **We measure the machine, never the person** (§4). Nothing here counts
 * anyone's activity: a human turn appears only as a denominator, there is no
 * day, no series, no comparison with last week — a number that goes up would
 * become a score again.
 *
 * The screen has one claim to check: *knowing where things are is cheaper than
 * looking for them*. So it shows the searching that precedes a write, and only
 * in turns that did write — a turn that answers a question searches for a
 * reason, and counting it would make an exchange read as groping.
 */
export default function Tooling({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [u, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void invoke<Usage>("usage_read", { projectId })
      .then(setUsage)
      .catch((e) => setError(String(e)));
  }, [projectId]);

  const tools = u?.tooling.tools ?? [];
  const turns = u?.tooling.turns ?? 0;
  const calls = tools.reduce((n, x) => n + x.calls, 0);
  const seeking = tools.reduce((n, x) => n + x.seeking, 0);

  const byKind = KINDS.map((kind) => {
    const mine = tools.filter((x) => x.kind === kind);
    return {
      kind,
      calls: mine.reduce((n, x) => n + x.calls, 0),
      seeking: mine.reduce((n, x) => n + x.seeking, 0),
    };
  }).filter((k) => k.calls > 0);

  const widest = Math.max(1, ...byKind.map((k) => k.calls));

  return (
    <Modal
      title={t("tooling.title")}
      subtitle={t("tooling.subtitle")}
      onClose={onClose}
      wide
      fill
    >
      <div {...cn("Consumption")}>
        {error && <p {...cn("hint")}>{error}</p>}
        {!u && !error && <p {...cn("hint")}>{t("usage.reading")}</p>}

        {u && turns === 0 && <p {...cn("hint")}>{t("tooling.empty")}</p>}

        {u && turns > 0 && (
          <>
            {/* The number the screen exists for, and beside it what it is a
                share of. One without the other says nothing: four searches a
                turn is a lot out of six calls and nothing out of sixty. */}
            <section {...cn("head")}>
              <div {...cn("figure")}>
                <span {...cn("cost")}>{per(seeking, turns)}</span>
                <span {...cn("since")}>{t("tooling.beforeWriting")}</span>
              </div>
              <div {...cn("figure")}>
                <span {...cn("cost")}>{per(calls, turns)}</span>
                <span {...cn("since")}>{t("tooling.allCalls")}</span>
              </div>
            </section>

            <p {...cn("hint")}>
              {t("tooling.turns", { turns: count(turns) })}
            </p>

            <section>
              <h3 {...cn("section")}>{t("tooling.byKind")}</h3>
              <div {...cn("rows")}>
                {byKind.map((k) => (
                  <Row
                    key={k.kind}
                    label={t(LABELS[k.kind])}
                    calls={k.calls}
                    seeking={k.seeking}
                    of={widest}
                  />
                ))}
              </div>
              <p {...cn("hint")}>{t("tooling.columns")}</p>
            </section>

            <section>
              <h3 {...cn("section")}>{t("tooling.byTool")}</h3>
              <div {...cn("rows")}>
                {tools.map((x) => (
                  <Row
                    key={x.name}
                    label={x.name}
                    calls={x.calls}
                    seeking={x.seeking}
                    of={tools[0]?.calls ?? 1}
                  />
                ))}
              </div>
            </section>

            {/* Said on the screen and not only in the code: a figure whose
                blind spot you don't know is a figure you read wrong. */}
            <p {...cn("hint")}>{t("tooling.blindSpot")}</p>
          </>
        )}
      </div>
    </Modal>
  );
}
