import { useMemo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { splitLinks } from "../lib/links";
import { parseRefs } from "../lib/refs";
import Ref from "./Ref";
import styles from "./Said.module.scss";

const cn = getClassName(styles);

const linked = (text: string, key: number): ReactNode[] =>
  splitLinks(text).map((p, i) =>
    p.href ? (
      <a
        key={`${key}-${i}`}
        href={p.href}
        onClick={(e) => {
          e.preventDefault();
          void invoke("open_external", { url: p.href }).catch((err) => console.error("open_external", p.href, err));
        }}
      >
        {p.text}
      </a>
    ) : (
      p.text
    )
  );

/** A blank that only separated a paragraph from an image isn't prose. */
function trimEdges(parts: ReactNode[]): ReactNode[] {
  const out = [...parts];
  if (typeof out[0] === "string") out[0] = out[0].replace(/^\s+/, "");
  const last = out.length - 1;
  if (typeof out[last] === "string") out[last] = out[last].replace(/\s+$/, "");
  return out.filter((p) => p !== "");
}

/**
 * A text written by a human, and the files it names.
 *
 * Attaching appends the paths to the text — that's what the agent reads, and it
 * stays true. But re-reading it, a line of path answers none of the questions
 * you actually have: “did I send the right screenshot?” needs the screenshot.
 *
 * So the paths are found again on the way out and shown for what they are
 * (`lib/refs`), **in place**. Alone on their line, which is what attaching
 * writes, they gather into a row of thumbnails — the shape it has always had.
 * Named inside a sentence, they stay inside the sentence, because that is the
 * whole point of having put them there.
 *
 * Nothing changes in what was sent. This is a rendering, and it applies
 * backwards to everything already written.
 *
 * **Its own file because two surfaces say the same thing.** A message in the
 * thread and the request of a task are both something you typed with a capture
 * in it; the second showed the raw path while the first showed the thumbnail.
 * Copying the twenty lines would have let them drift apart again — which is the
 * reason `lib/refs` exists at all.
 *
 * **No cross.** `Ref` only draws one when something can be taken back, and
 * nothing here is still yours to edit: this renders what was already written.
 *
 * How the prose reads — its colour, its size — belongs to the surface, not
 * here: the head of a turn is not the body of a task. Hence `className`, which
 * lands on each block of text.
 */
export default function Said({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const nodes = useMemo(() => parseRefs(text), [text]);

  const out: ReactNode[] = [];
  let para: ReactNode[] = [];
  let row: string[] = [];

  const flushRow = () => {
    if (row.length === 0) return;
    out.push(
      <div key={out.length} {...cn("shots")}>
        {row.map((p) => (
          <Ref key={p} path={p} block />
        ))}
      </div>
    );
    row = [];
  };

  const flushPara = () => {
    const parts = para.length > 0 ? trimEdges(para) : [];
    para = [];
    if (parts.length === 0) return;
    out.push(
      <div key={out.length} {...cn("text").merge(className)}>
        {parts}
      </div>
    );
  };

  nodes.forEach((n, i) => {
    if (n.kind === "ref" && n.block) {
      // The prose that came before closes here: what follows is the picture,
      // not the end of the sentence.
      flushPara();
      row.push(n.path);
      return;
    }
    // A lone newline between two blocks is their separator, and belongs to
    // neither. Anything else reopens a paragraph.
    if (n.kind === "text" && row.length > 0 && !n.text.trim()) return;
    flushRow();
    if (n.kind === "text") para.push(...linked(n.text, i));
    else para.push(<Ref key={i} path={n.path} block={false} />);
  });
  flushPara();
  flushRow();

  return <>{out}</>;
}
