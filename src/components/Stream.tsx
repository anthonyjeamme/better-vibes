import { useEffect, useState } from "react";
import {
  Brain,
  ChevronRight,
  FileDiff,
  Hammer,
  Terminal,
  TriangleAlert,
  User,
} from "lucide-react";
import { diffLines, type Row } from "../lib/linediff";
import getClassName from "../lib/classname";
import { baseName, isImage } from "../lib/path";
import Shot from "./Shot";
import type { Diff, Entry } from "../store/acpStream";
import { Markdown } from "./Markdown";
import ServiceWidget from "./ServiceWidget";
import styles from "./Stream.module.scss";
import { translate } from "../i18n";

const cn = getClassName(styles);

type ToolEntry = Extract<Entry, { kind: "tool" }>;
type Group =
  | { kind: "entry"; e: Entry }
  | { kind: "tools"; items: ToolEntry[] };

/** Folds consecutive tool calls into a single block. */
function group(entries: Entry[]): Group[] {
  const out: Group[] = [];
  for (const e of entries) {
    const last = out[out.length - 1];
    // A file change isn't tool noise: it's what you have to re-read. It leaves
    // the foldable group and lives for itself.
    if (e.kind === "tool" && e.diffs?.length) {
      out.push({ kind: "entry", e });
    } else if (e.kind === "tool") {
      if (last?.kind === "tools") last.items.push(e);
      else out.push({ kind: "tools", items: [e] });
    } else {
      out.push({ kind: "entry", e });
    }
  }
  return out;
}

/**
 * Rendering of the agent's transcript. Shared by the conversation and by a
 * task's detail — the same stream, seen from two places.
 */
/**
 * The mechanics of a turn, reduced to **one live line**.
 *
 * What you're trying to see while an agent works comes down to one fact:
 * *something is happening*. The detail — the tools, the intermediate thinking —
 * is rarely read, and never usefully in the moment; the charter goes as far as
 * saying that “watching an agent work is precisely what we want to stop doing”.
 *
 * Nothing is lost for all that: everything stays in the transcript, and a click
 * reopens what is folded. It's a rendering, not a filter — the distinction
 * matters the day something goes wrong.
 */
function Working({ items }: { items: ToolEntry[] }) {
  const [open, setOpen] = useState(false);
  const last = items[items.length - 1];

  return (
    <div {...cn("working")}>
      <button {...cn("workingHead")} onClick={() => setOpen((v) => !v)}>
        <span {...cn("pulse")} />
        <span {...cn("workingLast")}>{last?.title ?? "…"}</span>
        {items.length > 1 && (
          <span {...cn("toolsCount")}>{items.length}</span>
        )}
      </button>

      {open && (
        <div {...cn("toolsList")}>
          {items.map((t, i) => (
            <div key={i} {...cn("toolsItem")}>
              <span>{t.title}</span>
              <span {...cn("toolState", { state: t.status })}>{t.status}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Stream({
  entries,
  projectId,
  quiet = false,
  live = false,
}: {
  entries: Entry[];
  projectId: string;
  /**
   * Reduced density: the mechanics disappear, what's left is what can be
   * re-read — what was said, and what changed. A **personal** setting
   * (`prefs.ts`).
   */
  quiet?: boolean;
  /** A turn is in flight: that's what justifies the live line. */
  live?: boolean;
}) {
  const groups = group(entries);

  if (quiet) {
    // File changes aren't mechanics: the line “page.module.css +12 −3” is the
    // shortest form of “something changed, and here's where”. Removing it would
    // leave you with no evidence.
    const kept = groups.filter(
      (g) => g.kind !== "tools" && !(g.kind === "entry" && g.e.kind === "thought")
    );
    // A single tool group is enough for the live line: the one at the end, that
    // is, what is happening now.
    const tail = groups.filter((g) => g.kind === "tools").pop();

    return (
      <>
        {kept.map((g, i) =>
          g.kind === "entry" ? (
            <EntryView key={i} e={g.e} projectId={projectId} />
          ) : null
        )}
        {live && tail?.kind === "tools" && <Working items={tail.items} />}
      </>
    );
  }

  return (
    <>
      {groups.map((g, i) =>
        g.kind === "tools" ? (
          <ToolGroup key={i} items={g.items} />
        ) : (
          <EntryView key={i} e={g.e} projectId={projectId} />
        )
      )}
    </>
  );
}

/**
 * Tools are noise until something goes wrong: folded by default, we only show
 * the last one.
 */
function ToolGroup({ items }: { items: ToolEntry[] }) {
  const [open, setOpen] = useState(false);
  const last = items[items.length - 1];
  const failed = items.some((t) => t.status === "failed");

  return (
    <div {...cn("tools", { failed })}>
      <button {...cn("toolsHead")} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
        <Hammer size={12} strokeWidth={1.75} />
        <span {...cn("toolsLast")}>{open ? "Tools" : last.title}</span>
        {items.length > 1 && <span {...cn("toolsCount")}>{items.length}</span>}
        {!open && (
          <span {...cn("toolState", { state: last.status })}>{last.status}</span>
        )}
      </button>

      {open && (
        <div {...cn("toolsList")}>
          {items.map((t, i) => (
            <div key={i} {...cn("toolsItem")}>
              <span>{t.title}</span>
              <span {...cn("toolState", { state: t.status })}>{t.status}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A sent message: its text, and its attachments as images.
 *
 * Attaching appends the paths to the message — that's what the agent reads, and
 * it stays true. But re-reading a thread, a line of path answers none of the
 * questions you actually have: “did I send the right screenshot?” needs the
 * screenshot. So the lines that name an image are **rendered** as one, without
 * anything changing in what was sent.
 */
function Said({ text }: { text: string }) {
  const lines = text.split("\n");
  const shots = lines.filter((l) => isImage(l.trim()));
  const said = lines
    .filter((l) => !isImage(l.trim()))
    .join("\n")
    .trim();

  return (
    <>
      {said && <div {...cn("text")}>{said}</div>}
      {shots.length > 0 && (
        <div {...cn("shots")}>
          {shots.map((p) => (
            <Shot key={p} path={p.trim()} />
          ))}
        </div>
      )}
    </>
  );
}

function EntryView({ e, projectId }: { e: Entry; projectId: string }) {
  if (e.kind === "tool") {
    return (
      <>
        {(e.diffs ?? []).map((d, i) => (
          <DiffView key={i} diff={d} />
        ))}
      </>
    );
  }

  if (e.kind === "service") {
    return <ServiceWidget projectId={projectId} serviceId={e.serviceId} />;
  }

  if (e.kind === "error") {
    return (
      <div {...cn("error")}>
        <TriangleAlert size={14} strokeWidth={1.75} />
        <span>{e.text}</span>
      </div>
    );
  }

  if (e.kind === "thought") {
    return (
      <details {...cn("thought")}>
        <summary>
          <Brain size={12} strokeWidth={1.75} />
          {translate("stream.thinking")}
        </summary>
        <div {...cn("thoughtBody")}>{e.text}</div>
      </details>
    );
  }

  if (e.kind === "user") {
    return (
      <div {...cn("user", { steering: e.steering })}>
        <div {...cn("label")}>
          <User size={12} strokeWidth={2} />
          {translate(e.steering ? "stream.youMidTurn" : "stream.you")}
        </div>
        {/* The question asked disappears with its widget: without it, “the
            second one” on its own means nothing when you re-read. */}
        {e.question && <div {...cn("asked")}>{e.question}</div>}
        <Said text={e.text} />
      </div>
    );
  }

  /**
   * A command's result, folded onto one line.
   *
   * It isn't an answer: `/compact` rewrites the conversation, `/context`
   * describes its state. Rendered as an ordinary message, it made it look like
   * the agent was talking to you when it was rendering an account — and it took
   * a whole screen to do it.
   *
   * The title takes the first line of what it wrote: it's the one that knows
   * what it has just done, we don't summarise it in its place.
   */
  if (e.kind === "agent" && e.command) {
    const head = (e.text.split(/\r?\n/).find((l) => l.trim()) ?? "")
      .replace(/^#+\s*/, "")
      .replace(/[*_`]/g, "")
      .slice(0, 80);
    return (
      <details {...cn("command")}>
        <summary>
          <Terminal size={12} strokeWidth={1.75} />
          <b>{e.command}</b>
          {head && <span>{head}</span>}
        </summary>
        <div {...cn("commandBody")}>
          <Markdown>{e.text}</Markdown>
        </div>
      </details>
    );
  }

  return (
    <div {...cn("agent")}>
      <Markdown>{e.text}</Markdown>
    </div>
  );
}

/**
 * A file change, as it is.
 *
 * Folded to three summary lines by default: on a long turn there are twenty,
 * and twenty unfolded diffs read no better than none. The count alone is enough
 * to decide whether you want to look.
 */
/**
 * The diffs already computed, for the life of the window.
 *
 * A transcript is re-rendered on every token and remounted on every tab switch.
 * Without this, the same comparison was redone from scratch each time — for a
 * result that cannot change, since it is derived from two frozen strings.
 */
const diffs = new Map<string, Row[]>();

function DiffView({ diff }: { diff: Diff }) {
  const [open, setOpen] = useState(false);

  /**
   * **Computed when the browser is idle, never during the render.**
   *
   * Reopening a project loads two hundred and fifty entries, up to fifty of
   * which carry a diff. Each one used to lay out its longest common
   * subsequence at mount — on the main thread, all at once, even though the
   * block is folded and nobody is looking. Landing on a conversation took half
   * a minute of stuttering, and nothing on screen explained why.
   *
   * `requestIdleCallback` spreads them over the frames that follow: the
   * transcript appears at once, and the counts fill in a beat later. That
   * order is the right one — you come back to a conversation to see where you
   * were, not to read a diff.
   */
  const key = `${diff.path} ${diff.oldText} ${diff.newText}`;
  const [rows, setRows] = useState<Row[] | null>(() => diffs.get(key) ?? null);

  useEffect(() => {
    if (rows) return;
    const compute = () => {
      const found = diffLines(diff.oldText, diff.newText);
      diffs.set(key, found);
      setRows(found);
    };
    // Opened, it's no longer background work: the person is waiting for it.
    if (open) {
      compute();
      return;
    }
    const idle = window.requestIdleCallback?.(compute, { timeout: 2000 });
    if (idle === undefined) {
      const t = window.setTimeout(compute, 0);
      return () => window.clearTimeout(t);
    }
    return () => window.cancelIdleCallback?.(idle);
  }, [key, rows, open, diff.oldText, diff.newText]);

  const added = (rows ?? []).filter((r) => r.op === "+").length;
  const removed = (rows ?? []).filter((r) => r.op === "-").length;
  const name = baseName(diff.path);

  return (
    <div {...cn("diff")}>
      <button {...cn("diffHead")} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
        <FileDiff size={12} strokeWidth={1.75} />
        <span {...cn("diffName")} title={diff.path}>
          {name}
        </span>
        {added > 0 && <span {...cn("plus")}>+{added}</span>}
        {removed > 0 && <span {...cn("minus")}>−{removed}</span>}
      </button>

      {open && rows && (
        <div {...cn("diffBody")}>
          {rows.map((r, i) => (
            <div key={i} {...cn("row", { add: r.op === "+", del: r.op === "-" })}>
              <span {...cn("sign")}>{r.op}</span>
              <span {...cn("code")}>{r.text || " "}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
