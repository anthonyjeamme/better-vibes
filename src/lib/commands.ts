/**
 * Where a slash goes.
 *
 * There were two input surfaces and two behaviours: the columns intercepted
 * `/clear` and `/rename`, the single conversation intercepted nothing at all.
 * Typing `/clear` in what looked like the same place therefore sent “/clear”
 * to the agent on one side and started over on the other.
 *
 * And in both cases, **an unknown command went out anyway**: it reached the
 * agent as text, it answered beside the point, and nothing said the command
 * didn't exist. That's the trap `LOCAL`'s comment already described without
 * closing.
 *
 * So the rule lives here, and nowhere else. Surfaces declare what they know
 * how to do; they don't re-decide what exists.
 */

import { translate } from "../i18n";

export interface Command {
  name: string;
  /** For our own commands, a catalogue key. `all()` resolves it. */
  hint: string;
}

/** Start over: fresh session, context forgotten. */
export const CLEAR: Command = {
  name: "/clear",
  hint: "commands.clear",
};

/** Rename the tab. Only means something where there is a tab to name. */
export const RENAME: Command = {
  name: "/rename",
  hint: "commands.rename",
};

/**
 * Resend a message at a regular interval. Ours, and it wins over Claude Code's
 * own `/loop`: that one waits for a wake-up the CLI schedules for itself, and
 * nothing delivers it through the agent bridge — see `store/loop`.
 */
export const LOOP: Command = {
  name: "/loop",
  hint: "commands.loop",
};

/** What the agent announces it can do, as it announces it. */
export interface Announced {
  name: string;
  description?: string;
}

/**
 * What looks like a command.
 *
 * A single word, starting with a slash, with no second slash: without that
 * guard, “/home/tony/x is broken” would be taken for an unknown command and
 * refused when it is a sentence.
 */
const LOOKS_LIKE = /^\/[A-Za-z][\w-]*$/;

/** Everything that exists here, local first — it wins on a name clash. */
export function all(local: Command[], announced: Announced[]): Command[] {
  return [
    // Our own commands carry a catalogue key rather than a sentence: they are
    // ours to word, where an announced command comes with the agent's own
    // description and is shown as it came.
    ...local.map((c) => ({ ...c, hint: translate(c.hint) })),
    ...announced
      .map((c) => ({
        name: `/${c.name.replace(/^\//, "")}`,
        hint: c.description ?? "",
      }))
      .filter((c) => !local.some((l) => l.name === c.name)),
  ];
}

/**
 * The command a message **is**, for whoever re-reads it.
 *
 * `sent` is what we knew when it went out, and it is the authority: it is the
 * only thing that can tell `/compact focus on the API` — a command with an
 * argument — from a sentence that happens to start with a slash.
 *
 * Without it we only recognise the bare form, and that restraint is the point.
 * A transcript read back from disk (`session_tail`) carries no memory of what
 * was routed where; `/context` alone on its line is still plainly a command,
 * while `/tmp is full` is a sentence and must stay one.
 */
export function asked(
  text: string,
  sent?: string
): { name: string; arg: string } | null {
  const body = text.trim();
  const name = sent ?? (LOOKS_LIKE.test(body) ? body : null);
  if (!name || !body.startsWith(name)) return null;
  const rest = body.slice(name.length);
  // The name has to end where the word ends: `/co` in front of `/compact` is
  // not that command, it's the start of another one.
  if (rest && !/^\s/.test(rest)) return null;
  return { name, arg: rest.trim() };
}

export type Routed =
  /**
   * To the agent. `command` is set when it is an announced **command**: it must
   * then go out alone — the harness only recognises it at the start of a
   * message, and the situation block in front would push it out of reach — and
   * its result is not an answer, but a report.
   */
  | { to: "agent"; command?: string }
  /** To us: we're the ones who know how to do it. */
  | { to: "local"; name: string; arg: string }
  /** Nowhere — and that has to be said rather than sent into the void. */
  | { to: "nowhere"; name: string; known: Command[] };

export function route(
  text: string,
  local: Command[],
  announced: Announced[]
): Routed {
  if (!text.startsWith("/")) return { to: "agent" };

  const first = text.split(/\s+/)[0];
  if (!LOOKS_LIKE.test(first)) return { to: "agent" };

  const arg = text.slice(first.length).trim();
  if (local.some((c) => c.name === first)) {
    return { to: "local", name: first, arg };
  }
  // What the agent announced, it knows how to handle: we don't interfere — but
  // we send it bare, or it won't recognise it.
  if (announced.some((c) => `/${c.name.replace(/^\//, "")}` === first)) {
    return { to: "agent", command: first };
  }

  /**
   * **An empty list is silence, not a denial.**
   *
   * The agent announces what it can do with `available_commands_update`, and
   * that arrives some time after the session opens. Before it does — right
   * after a reload, or before the first turn — we know nothing. Refusing then
   * told you `/compact` didn't exist in a window where it plainly did, and it
   * was unanswerable: you can't insist.
   *
   * So we defer. Sending an unknown name bare is the trap this file was written
   * to close, but the two mistakes don't cost the same: an agent that doesn't
   * recognise a command says so itself, in one line, and it is the authority on
   * the question — whereas our refusal is final and wrong. We only claim to
   * know once we've been told.
   */
  if (announced.length === 0) return { to: "agent", command: first };

  return { to: "nowhere", name: first, known: all(local, announced) };
}

/**
 * What we suggest while typing.
 *
 * **The same list that authorises sending**: suggesting one thing and
 * refusing another would be worse than suggesting nothing.
 */
export function suggest(
  draft: string,
  local: Command[],
  announced: Announced[]
): Command[] {
  if (!draft.startsWith("/") || draft.includes(" ")) return [];
  return all(local, announced).filter((c) => c.name.startsWith(draft));
}
