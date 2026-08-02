import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { acp, MAIN, type Ask, type PermissionRequest } from "../acp";
import { subscribe } from "../lib/subscribe";

/**
 * The agent's stream, taken out of the conversation.
 *
 * It lived in the `Conversation` component, which forced you to switch there
 * to know what was happening. Yet the conversation must not be a compulsory
 * stop: a running task must be able to show **its** transcript where it is.
 * Hence a shared state, subscribed once.
 */

export type Entry =
  | {
      kind: "user";
      text: string;
      steering?: boolean;
      /**
       * The question this message answers, when it is an answer to one.
       *
       * Without it, “The second one” alone in the transcript means nothing any
       * more: the question disappeared with the widget, and you re-read a
       * choice without knowing what it was about.
       */
      question?: string;
    }
  | {
      kind: "agent";
      text: string;
      /**
       * The command that produced this text, when it is one.
       *
       * It is **not** an answer: `/compact` rewrites the conversation,
       * `/context` describes its state. Rendered as an ordinary message, they
       * make it look like the agent is talking to you when it is rendering an
       * account.
       *
       * We don't guess it — the adapter emits no signal, the word “compact”
       * doesn't even appear in its code. We **know** it: we are the ones who
       * sent the command.
       */
      command?: string;
    }
  | { kind: "thought"; text: string }
  | {
      kind: "tool";
      id: string;
      title: string;
      status: string;
      /**
       * The file changes carried by the call.
       *
       * We'd been receiving them all along — the adapter puts them in the
       * call's content, for `Edit` as for `Write` — and we kept only the
       * title. Re-reading a change blind, trusting the tool's name, is exactly
       * what we don't want.
       */
      diffs?: Diff[];
    }
  | { kind: "service"; serviceId: string }
  | { kind: "error"; text: string };

export interface Diff {
  path: string;
  oldText: string;
  newText: string;
}

/** Extracts the changes from a tool call's content. */
function diffsOf(content: unknown): Diff[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (c): c is { type: string; path?: string; oldText?: string; newText?: string } =>
        !!c && typeof c === "object" && (c as { type?: string }).type === "diff"
    )
    .map((c) => ({
      path: String(c.path ?? ""),
      // `oldText` is null for a creation: that's a whole addition, not missing
      // data.
      oldText: c.oldText ?? "",
      newText: c.newText ?? "",
    }));
}

export type Status = "idle" | "starting" | "ready" | "busy" | "dead";

/** The command whose result we're waiting for, if there is one. */
export interface Usage {
  used?: number;
  size?: number;
  cost?: number;
  cachedRead?: number;
}

export interface StreamState {
  status: Status;
  entries: Entry[];
  usage: Usage;
  permission: PermissionRequest | null;
  /**
   * What we wrote while a turn was running, and which hasn't gone out yet.
   *
   * Sending it straight away inserted it **in the middle** of the text being
   * written: you no longer knew what the agent had read before, nor whether
   * what followed answered this question or the previous one. A message waits
   * its turn, visibly, then goes — or goes at once if you interrupt.
   */
  queued: string[];
  /** The question asked by the agent, while it waits. */
  ask: Ask | null;
  /**
   * The plan the agent keeps itself.
   *
   * It was already arriving in the stream — `session/update` pushes it on
   * every revision — and we threw it away. Yet it's the only view of what it
   * intends to do **before** it has done it.
   */
  plan: { text: string; status: string }[];
  /** The service we've just sent the agent back to, if there is one. */
  redirect: { serviceId: string; serviceName: string } | null;
  error: string | null;
  /** Index where the current turn started — so we only show that one. */
  turnStart: number;
  /** Number of turns sent and not yet finished. */
  inFlight: number;
  /** What the agent said in the last turn. The turn is self-sufficient. */
  lastTurnText: string;
  /** Bumped at the end of every turn — a reliable trigger. */
  turnSeq: number;
  /** The session was resumed rather than created. */
  resumed: boolean;
  /** Older messages have been removed from the display. */
  trimmed: boolean;
  /**
   * What the agent says it can do, as it announces it.
   *
   * We don't guess: offering a command it doesn't understand sends it to it in
   * the clear, and it answers beside the point. That happened with `/clear`.
   */
  commands: { name: string; description?: string }[];
  /** The command whose result the current turn is. */
  commandTurn: string | null;
  /**
   * What is set on the session: the model, the effort, the mode.
   *
   * **Announced by the agent, never guessed.** Effort levels depend on the
   * chosen model, and changing model can make them disappear — it alone knows,
   * and it pushes the whole list back when it moves.
   */
  config: ConfigOption[];
  /**
   * Does the agent accept a word slipped into its turn?
   *
   * Announced by it at initialisation. We don't assume it: an older adapter
   * would answer “unknown method”, and we'd have lost the message.
   */
  canSteer: boolean;
}

export interface ConfigOption {
  id: string;
  name: string;
  currentValue?: string;
  options?: { value: string; name: string; description?: string }[];
}

/** We keep only what can be chosen: an option with no list isn't a choice. */
function readConfig(raw: unknown): ConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (o): o is ConfigOption =>
      !!o && typeof o.id === "string" && Array.isArray(o.options)
  );
}

const SERVICE_ACTION = /better-vibes__service_(start|stop|restart)$/;

const EMPTY: StreamState = {
  status: "idle",
  entries: [],
  usage: {},
  permission: null,
  queued: [],
  ask: null,
  plan: [],
  redirect: null,
  error: null,
  turnStart: 0,
  inFlight: 0,
  lastTurnText: "",
  turnSeq: 0,
  resumed: false,
  trimmed: false,
  commands: [],
  config: [],
  canSteer: false,
  commandTurn: null,
};

/**
 * One state **per conversation**.
 *
 * They live side by side: three columns, three agents, three transcripts.
 * Nothing is shared — that's what lets you open one anywhere without wondering
 * which is “the right one” (charter §2).
 */
const states = new Map<string, StreamState>();
const listeners = new Map<string, Set<() => void>>();
/** Each conversation's project — so we know where to write its transcript. */
const projects = new Map<string, string>();
let wired = false;

function stateOf(key: string): StreamState {
  return states.get(key) ?? EMPTY;
}

function listenersOf(key: string): Set<() => void> {
  let s = listeners.get(key);
  if (!s) listeners.set(key, (s = new Set()));
  return s;
}

/**
 * How many messages a conversation keeps on screen.
 *
 * A long exchange ended up laying thousands of nodes in the page, and every
 * chunk received made them all recompute — typing gets sluggish well before
 * you notice.
 *
 * So we cut from the top, and without regret: **you almost never scroll back
 * that far**, and above all the conversation isn't here. It's in the session
 * file, whole, re-readable; what the window shows is only a view of its end.
 */
const MAX_ENTRIES = 250;

/**
 * How many entries a **reopened** conversation shows.
 *
 * Not the same question as `MAX_ENTRIES`, which caps a session growing under
 * your eyes. Here you are arriving: what you're after is where you left off,
 * and everything above it is weight — to parse, to lay out, to reflow, all of
 * it while you wait in front of a screen that seems to be doing something
 * without saying what.
 *
 * Nothing is lost: the whole transcript stays in its file, and the agent's own
 * memory never depended on this.
 */
const REOPEN = 40;

function set(key: string, patch: Partial<StreamState>) {
  const next = { ...stateOf(key), ...patch };

  // Done here rather than at every place that writes: there are five, and the
  // one you'd forget would be exactly the one that overflows.
  if (next.entries.length > MAX_ENTRIES) {
    const cut = next.entries.length - MAX_ENTRIES;
    next.entries = next.entries.slice(cut);
    // `turnStart` is an index into this array: without this shift it would
    // point at the wrong message and the current turn would display crooked.
    next.turnStart = Math.max(0, next.turnStart - cut);
    next.trimmed = true;
  }

  states.set(key, next);
  listenersOf(key).forEach((l) => l());
}

/** Merges successive chunks of the same kind. */
function push(key: string, e: Entry) {
  const state = stateOf(key);
  const last = state.entries[state.entries.length - 1];
  if (
    last &&
    (e.kind === "agent" || e.kind === "thought") &&
    last.kind === e.kind
  ) {
    const merged = { ...last, text: last.text + e.text } as Entry;
    set(key, { entries: [...state.entries.slice(0, -1), merged] });
    return;
  }
  set(key, { entries: [...state.entries, e] });
}

function wire() {
  if (wired) return;
  wired = true;

  subscribe(
    acp.onNotification((key, n) => {
      if (n.method !== "session/update" || !n.params.update) return;
      const u = n.params.update as Record<string, never> & {
        sessionUpdate: string;
      };

      switch (u.sessionUpdate) {
        case "agent_message_chunk": {
          // The marking happens here, at the source: the turn knows what it is,
          // and the rendering has nothing left to infer from the text.
          const cmd = stateOf(key).commandTurn;
          push(key, {
            kind: "agent",
            text: textOf(u.content),
            ...(cmd ? { command: cmd } : {}),
          });
          break;
        }
        case "agent_thought_chunk":
          push(key, { kind: "thought", text: textOf(u.content) });
          break;
        case "tool_call": {
          const name = String(u.title ?? u.kind ?? "outil");
          const serviceId = (u.rawInput as { id?: string } | undefined)?.id;
          if (serviceId && SERVICE_ACTION.test(name)) {
            push(key, { kind: "service", serviceId });
            break;
          }
          set(key, {
            entries: [
              ...stateOf(key).entries,
              {
                kind: "tool",
                id: String(u.toolCallId ?? ""),
                title: name,
                status: String(u.status ?? "pending"),
                diffs: diffsOf(u.content),
              },
            ],
          });
          break;
        }
        case "tool_call_update":
          set(key, {
            entries: stateOf(key).entries.map((e) =>
              e.kind === "tool" && e.id === String(u.toolCallId)
                ? {
                    ...e,
                    status: String(u.status ?? e.status),
                    // The diff arrives with the update, not with the call: only
                    // once the write is done do we know the before.
                    diffs: diffsOf(u.content).length ? diffsOf(u.content) : e.diffs,
                  }
                : e
            ),
          });
          break;
        case "plan":
          set(key, {
            plan: (
              (u.entries as { content?: string; status?: string }[] | undefined) ??
              []
            )
              .filter((e) => e?.content)
              .map((e) => ({
                text: String(e.content),
                status: String(e.status ?? "pending"),
              })),
          });
          break;
        case "config_option_update":
          set(key, { config: readConfig(u.configOptions) });
          break;
        case "available_commands_update":
          set(key, {
            commands: (
              (u.availableCommands as
                | { name: string; description?: string }[]
                | undefined) ?? []
            ).filter((c) => c?.name),
          });
          break;
        case "usage_update":
          set(key, {
            usage: {
              used: Number(u.used ?? 0),
              size: Number(u.size ?? 0),
              cost: (u.cost as { amount?: number } | undefined)?.amount,
              cachedRead: stateOf(key).usage.cachedRead,
            },
          });
          break;
        default:
          break;
      }
    })
  );

  subscribe(
    acp.onTurnEnd((key, t) => {
      const before = stateOf(key);
      const inFlight = Math.max(0, before.inFlight - 1);
      const cachedRead = (
        t.result?.usage as Record<string, number> | undefined
      )?.cachedReadTokens;
      set(key, {
        inFlight,
        status: inFlight === 0 ? "ready" : "busy",
        usage: {
          ...before.usage,
          cachedRead: cachedRead ?? before.usage.cachedRead,
        },
        lastTurnText: t.text ?? "",
        turnSeq: before.turnSeq + 1,
        // The turn is over: what comes next is no longer the command's result.
        commandTurn: null,
      });
      if (!t.ok) push(key, { kind: "error", text: String(t.error) });

      // The queue goes now, and only now. After an interruption too: that's
      // precisely what you expect from a stop — that it moves on, not that it
      // loses what you wrote.
      if (inFlight === 0) void streamOf(key).flush();

      // We save at the end of a turn, not on every chunk: one write per turn is
      // enough, and the stream stays fluid.
      const projectId = projects.get(key);
      if (projectId) {
        void invoke("transcript_write", {
          projectId,
          conversation: key,
          entries: stateOf(key).entries,
        }).catch(() => {});
      }
    })
  );

  subscribe(acp.onPermission((key, p) => set(key, { permission: p })));
  subscribe(acp.onRedirect((key, r) => set(key, { redirect: r })));
  subscribe(acp.onAsk((key, a) => set(key, { ask: a })));
  subscribe(acp.onClosed((key) => set(key, { status: "dead" })));
}

function textOf(content: unknown): string {
  const c = content as { type?: string; text?: string } | undefined;
  return c?.type === "text" && c.text ? c.text : "";
}

// ----------------------------------------------------------------- actions

/**
 * The actions of **one** conversation.
 *
 * We make one view per identifier rather than a singleton: that's what lets
 * three columns live in parallel without talking to each other.
 */
export function streamOf(key: string) {
  return {
    async start(projectId: string) {
      wire();
      projects.set(key, projectId);
      const st = stateOf(key);
      if (st.status === "ready" || st.status === "busy") return;
      set(key, { status: "starting", error: null });
      try {
        const info = await acp.start(projectId, key);

        // The agent finds its memory again through `session/load`, but doesn't
        // replay the history: we reload our own copy of the transcript, or the
        // screen is empty while it remembers everything.
        if (stateOf(key).entries.length === 0) {
          const saved = await invoke<Entry[]>("transcript_read", {
            projectId,
            conversation: key,
          });
          if (saved.length > 0) {
            // **Only the tail.** Reopening a project rebuilt two hundred and
            // fifty entries at once — markdown, tool blocks, thumbnails, diffs
            // — and the transcript settled for a good half minute, jumping as
            // each height landed. Nothing on screen explained it.
            //
            // Coming back to a conversation, what you want is where you left
            // off, immediately. Not the history: that lives in the file, and
            // in the agent's own memory. `REOPEN` is deliberately much smaller
            // than `MAX_ENTRIES` — the latter caps a session that grows under
            // your eyes, this one caps what you're shown on arrival.
            const tail = saved.slice(-REOPEN);
            set(key, {
              entries: tail,
              turnStart: tail.length,
              trimmed: tail.length < saved.length,
            });
          }
        }
        set(key, {
          status: "ready",
          resumed: Boolean(info?.resumed),
          // The opening reply already carries the options: no need for one more
          // request to know which models exist.
          config: readConfig(
            (info as { session?: { configOptions?: unknown } } | null)?.session
              ?.configOptions
          ),
          canSteer: Boolean(
            (
              info as {
                initialize?: { _meta?: { steering?: { supported?: boolean } } };
              } | null
            )?.initialize?._meta?.steering?.supported
          ),
        });
      } catch (e) {
        set(key, { status: "dead", error: String(e) });
        throw e;
      }
    },

    /**
     * Sends a turn. `steering` marks a message sent **while** a turn is
     * running — it stays visible in the transcript, distinguished, so you know
     * on re-reading who redirected what.
     */
    async prompt(
      text: string,
      opts: {
        echo?: boolean;
        echoText?: string;
        steering?: boolean;
        /**
         * The command, when it is one. Its presence implies `bare`: it goes out
         * alone, with no situation at the head — and its result will be marked.
         */
        command?: string;
      } = {}
    ) {
      wire();
      const projectId = projects.get(key);
      if (!projectId) throw new Error("conversation without a project");

      // We don't forbid writing while the agent starts: we keep the message and
      // open the session before sending it. Waiting is the machine's job, not
      // the human's.
      const st = stateOf(key);

      // A turn is running: we queue rather than cut in. The message stays
      // visible, you can remove it, and it goes at the end.
      if (st.inFlight > 0 && opts.echo !== false) {
        set(key, { queued: [...st.queued, text] });
        return;
      }

      if (st.status !== "ready" && st.status !== "busy") {
        await this.start(projectId);
      }

      if (opts.echo !== false) {
        // A task sends a technical prompt; we show the human request.
        push(key, {
          kind: "user",
          text: opts.echoText ?? text,
          steering: opts.steering,
        });
      }
      if (!opts.steering) set(key, { turnStart: stateOf(key).entries.length });
      set(key, { commandTurn: opts.command ?? null });
      set(key, { inFlight: stateOf(key).inFlight + 1, status: "busy" });
      try {
        await acp.prompt(projectId, key, text, !!opts.command);
      } catch (e) {
        const n = Math.max(0, stateOf(key).inFlight - 1);
        set(key, { inFlight: n, status: n === 0 ? "ready" : "busy" });
        push(key, { kind: "error", text: String(e) });
        throw e;
      }
    },

    /**
     * Waits for the current turn to end and returns what was said.
     *
     * We wait for `inFlight === 0`, not just one more turn: a message sent
     * along the way would increment the counter and make it look like an
     * ending. It's the same trap as for closing tasks.
     */
    waitTurn(): Promise<string> {
      const from = stateOf(key).turnSeq;
      return new Promise((resolve) => {
        const check = () => {
          const st = stateOf(key);
          if (st.turnSeq <= from || st.inFlight > 0) return;
          listenersOf(key).delete(check);
          resolve(st.lastTurnText);
        };
        listenersOf(key).add(check);
        check();
      });
    },

    cancel: () => {
      const projectId = projects.get(key);
      return projectId ? acp.cancel(projectId, key) : Promise.resolve();
    },

    /**
     * Slips a message **into the running turn**.
     *
     * The real `_session/steering`, and not a second `session/prompt`: that one
     * stacked one turn behind the other, which is not at all the same thing —
     * and it's what we were doing while believing we were doing this.
     *
     * Two fallbacks, and they matter as much as the nominal path. If the agent
     * doesn't announce it, or if it answers `promptRequired` — the turn ended
     * between our decision and the message arriving — we send normally.
     * Nothing is lost either way.
     */
    async steer(text: string) {
      const projectId = projects.get(key);
      if (!projectId) return;

      if (stateOf(key).canSteer && stateOf(key).inFlight > 0) {
        try {
          const res = await invoke<{ outcome?: string }>("acp_steer", {
            projectId,
            conversation: key,
            text,
          });
          if (res?.outcome === "injected") {
            push(key, { kind: "user", text, steering: true });
            return;
          }
        } catch {
          // Unknown method, dead session: we fall back on the normal send.
        }
      }

      await this.prompt(text).catch(() => {});
    },

    /**
     * Changes a session option. The reply is **authoritative**: the agent
     * decides what stays available, and choosing a model can remove the effort
     * levels.
     */
    setConfig: async (configId: string, value: string) => {
      const projectId = projects.get(key);
      if (!projectId) return;
      const res = await invoke<{ configOptions?: unknown }>("acp_set_config", {
        projectId,
        conversation: key,
        configId,
        value,
      });
      set(key, { config: readConfig(res?.configOptions) });
    },

    /** The process is only a cache: we kill it without losing anything. */
    stop: () => {
      const projectId = projects.get(key);
      return projectId ? acp.stop(projectId, key) : Promise.resolve();
    },

    answerPermission(optionId: string | null) {
      const p = stateOf(key).permission;
      const projectId = projects.get(key);
      if (!p || !projectId) return;
      void acp.respondPermission(projectId, key, p.requestId, optionId);
      set(key, { permission: null });
    },

    dismissRedirect: () => set(key, { redirect: null }),

    /**
     * Answers the agent's question. It really is waiting — the tool's thread is
     * blocked — so we remove it straight away: seeing it linger afterwards
     * would suggest it's still open.
     */
    answerAsk(text: string, picked: number | null = null) {
      const a = stateOf(key).ask;
      if (!a) return;
      set(key, { ask: null });
      // The answer enters the transcript as a message: without that it
      // disappears with the question, and on re-reading you no longer know what
      // was settled.
      push(key, { kind: "user", text, question: a.question });
      void acp.answerAsk(a.askId, text, picked);
    },

    /**
     * Sends what was waiting, in a single turn.
     *
     * Grouped rather than one turn per message: two sentences written one after
     * the other form a single intent — “do X”, “actually rather Y” — and
     * separating them would make the agent work on the first for nothing.
     */
    async flush() {
      const pending = stateOf(key).queued;
      if (!pending.length) return;
      set(key, { queued: [] });
      await this.prompt(pending.join("\n\n")).catch(() => {});
    },

    /** Removes a message from the queue before it goes out. */
    unqueue: (i: number) =>
      set(key, { queued: stateOf(key).queued.filter((_, n) => n !== i) }),

    /**
     * Empties the transcript **and the file**. Erasing it only in memory would
     * make it reappear on the next start: we'd have erased for nothing.
     */
    /**
     * Lays down a starting transcript — the end of a resumed session.
     *
     * The agent finds its memory again through `session/load` but replays
     * nothing: without this, you resume a thread and the screen stays empty
     * while it remembers everything.
     */
    seed(entries: Entry[]) {
      if (entries.length === 0) return;
      set(key, { entries, turnStart: entries.length });
      const projectId = projects.get(key);
      if (projectId) {
        void invoke("transcript_write", {
          projectId,
          conversation: key,
          entries,
        }).catch(() => {});
      }
    },

    /**
     * Starting over, for good.
     *
     * We empty the transcript **and its file**, and ask for a new session: the
     * adapter doesn't understand `/clear`, so forgetting on the agent's side
     * goes through here and not through a message it would take for a question.
     */
    async clear() {
      set(key, {
        entries: [],
        turnStart: 0,
        lastTurnText: "",
        status: "idle",
      });
      const projectId = projects.get(key);
      if (!projectId) return;
      await invoke("transcript_write", {
        projectId,
        conversation: key,
        entries: [],
      }).catch(() => {});
      await acp.reset(projectId, key).catch(() => {});
      await this.start(projectId).catch(() => {});
    },
    get: () => stateOf(key),
  };
}

/** The default conversation — the one for tasks and one-off questions. */
export const stream = streamOf(MAIN);

// ------------------------------------------------------------------- hook

export function useAcpStream(key: string = MAIN): StreamState {
  return useSyncExternalStore(
    (l) => {
      listenersOf(key).add(l);
      return () => listenersOf(key).delete(l);
    },
    () => stateOf(key)
  );
}
