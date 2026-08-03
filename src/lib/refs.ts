/**
 * The attachments named inside a message.
 *
 * Attaching **appends the paths to the text** — that's what the agent reads,
 * and it stays true. But re-reading a thread, a line of path answers none of
 * the questions you actually have: “did I send the right screenshot?” needs the
 * screenshot, not eighty characters of `C:\Users\…`.
 *
 * So we find them again on the way out, and show them for what they are.
 * Nothing changes in what was sent — this is a **rendering**, and it works
 * backwards on everything already written.
 *
 * Pure on purpose: it takes text and returns a list, so twenty cases can be
 * tried in a second without a window. Same reason as `report.ts`.
 */

// The extension is spelled out — the only place here where it is. It's what
// lets `node --experimental-strip-types` run this file as it is, which is the
// whole reason it lives apart. Vite and `tsc` both accept it
// (`allowImportingTsExtensions`).
import { isImage } from "./path.ts";

export type Node =
  /** Prose, newlines included. */
  | { kind: "text"; text: string }
  /** A file, and whether it stood alone on its line. */
  | { kind: "ref"; path: string; block: boolean };

/** Ours: written by `attachment_write`, `capture_shot` or the browser. */
const OURS = /\.better-vibes[\\/]/;

/** A separator and an extension. Enough to tell a path from a word. */
const LOOKS = /[\\/]/;
const EXT = /\.[a-z0-9]{2,5}$/i;

/**
 * A path set down in a sentence catches what surrounds it.
 *
 * `\S+` takes the punctuation with it, on both sides. Trailing was the obvious
 * one — the comma would have gone missing from the sentence. **Leading is the
 * one that bites**: `(path.png)` gave a reference whose path began with an
 * opening bracket, which points at nothing, and the bracket disappeared from
 * the line. It counted as one reference either way, so only rebuilding the text
 * and comparing showed it.
 */
const LEAD = /^[([{«"']+/;
const TRAIL = /[.,;:!?)\]}»"'…]+$/;

const path = (s: string) => LOOKS.test(s) && EXT.test(s);

/** The token without what the sentence put around it, and where it starts. */
function bare(token: string): { core: string; from: number } {
  const from = token.match(LEAD)?.[0].length ?? 0;
  return { core: token.slice(from).replace(TRAIL, ""), from };
}

/**
 * **Two rules, and the asymmetry is deliberate.**
 *
 * Alone on its line, any image counts: that's the shape attaching writes, and a
 * file dragged from the desktop is never copied — its path stays outside the
 * project. Refusing it would lose what already worked.
 *
 * Inside a sentence, only what **we** wrote. A message can perfectly well name
 * `src/lib/path.ts` in passing, and turning that into a broken chip would be a
 * worse bug than showing a path.
 */
function keeps(candidate: string, alone: boolean): boolean {
  if (!path(candidate)) return false;
  return OURS.test(candidate) || (alone && isImage(candidate));
}

/**
 * How a mention is written in the field, and read back out of it.
 *
 * Short on purpose: it lives in the middle of a sentence you are writing, and
 * the whole reason attachments left the field was that a path drowned the
 * message. And type-agnostic — `[image #1]` would have to be right about what
 * the file is, which is one more thing that can be wrong for no gain.
 *
 * **It is only a mention.** It designates what is in the row; it doesn't carry
 * it. Break it with a backspace and it degrades to prose — the attachment is
 * still attached, and still goes out. That's what makes plain text in a plain
 * `textarea` a safe place to put it.
 */
export const mention = (n: number) => `[#${n}]`;

/**
 * Mentions replaced by the real paths, on the way out.
 *
 * The agent gets the position for free: `[#1]` was where you wanted it, the
 * path lands there. Nothing else in the protocol has to know.
 *
 * A mention pointing at nothing is **left as written**. It means someone typed
 * `[#4]` by hand, or removed the attachment afterwards; substituting an empty
 * string would quietly take a word out of the sentence.
 */
export function resolve(
  text: string,
  pathOf: (n: number) => string | undefined
): { text: string; used: number[] } {
  const used: number[] = [];
  const out = text.replace(/\[#(\d+)\]/g, (whole, digits: string) => {
    const n = Number(digits);
    const p = pathOf(n);
    if (!p) return whole;
    if (!used.includes(n)) used.push(n);
    return p;
  });
  return { text: out, used };
}

export function parseRefs(text: string): Node[] {
  const out: Node[] = [];

  // Consecutive prose merges back into one node: the render sees paragraphs,
  // not the shreds the scan left behind.
  const say = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += t;
    else out.push({ kind: "text", text: t });
  };

  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const nl = i < lines.length - 1 ? "\n" : "";
    const alone = line.trim();

    if (alone && !/\s/.test(alone)) {
      const { core } = bare(alone);
      // Alone **and** bare: `(shot.png)` on its own line is a sentence, not an
      // attachment, and the brackets would have nowhere to go.
      if (core === alone && keeps(core, true)) {
        out.push({ kind: "ref", path: core, block: true });
        say(nl);
        return;
      }
    }

    let at = 0;
    for (const m of line.matchAll(/\S+/g)) {
      const { core, from } = bare(m[0]);
      if (!keeps(core, false)) continue;
      const start = m.index + from;
      say(line.slice(at, start));
      out.push({ kind: "ref", path: core, block: false });
      at = start + core.length;
    }
    say(line.slice(at) + nl);
  });

  return out;
}
