import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** A raw notification from the agent, forwarded as it came by Rust. */
export interface AcpNotification {
  method: string;
  params: {
    sessionId?: string;
    update?: Record<string, unknown>;
    [k: string]: unknown;
  };
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PermissionRequest {
  requestId: number;
  params: {
    toolCall?: { title?: string; kind?: string; rawInput?: unknown };
    options?: PermissionOption[];
  };
}

export interface Ask {
  askId: number;
  question: string;
  options: { label: string; hint?: string }[];
}

export interface TurnEnd {
  ok: boolean;
  result?: { stopReason?: string; usage?: Record<string, number> };
  error?: unknown;
  /** What the agent said during the turn — the turn is self-sufficient. */
  text?: string;
}

/**
 * A project's default conversation.
 *
 * Everything that isn't a column — a task launched from the workshop, a
 * question asked about a log — talks to that one.
 */
export const MAIN = "main";

/**
 * What a thread is for.
 *
 * `MAIN` carries executions — task resolution, a session, a question asked
 * about a log. It looks like a conversation, but it isn't one: nobody answers,
 * and you never come back to it. Columns, on the other hand, are real
 * exchanges. The distinction is decided **here**, by construction, rather than
 * asking every caller to declare it — they would forget.
 */
const kindOf = (conversation: string) =>
  conversation === MAIN ? "work" : "conversation";

/**
 * One agent **per conversation**.
 *
 * So every message carries its destination, and every event says where it came
 * from: without that, three columns would show the same transcript.
 */
export interface Addressed<T> {
  conversation: string;
  payload: T;
}

export const acp = {
  start: (projectId: string, conversation: string) =>
    invoke<Record<string, unknown>>("acp_start", {
      projectId,
      conversation,
      kind: kindOf(conversation),
    }),

  /**
   * `bare` sends the text alone, with no situation at the head. Reserved for
   * commands: they are only recognised at the start of a message.
   */
  prompt: (
    projectId: string,
    conversation: string,
    text: string,
    bare = false
  ) => invoke<void>("acp_prompt", { projectId, conversation, text, bare }),

  cancel: (projectId: string, conversation: string) =>
    invoke<void>("acp_cancel", { projectId, conversation }),

  stop: (projectId: string, conversation: string) =>
    invoke<void>("acp_stop", { projectId, conversation }),

  /** A new session: this is the real “start over”. */
  reset: (projectId: string, conversation: string) =>
    invoke<void>("acp_reset", { projectId, conversation }),

  respondPermission: (
    projectId: string,
    conversation: string,
    requestId: number,
    optionId: string | null
  ) =>
    invoke<void>("acp_respond_permission", {
      projectId,
      conversation,
      requestId,
      optionId,
    }),

  onNotification: (
    cb: (conversation: string, n: AcpNotification) => void
  ): Promise<UnlistenFn> =>
    listen<AcpNotification & { conversation: string }>(
      "acp://notification",
      (e) => cb(e.payload.conversation, e.payload)
    ),

  onPermission: (
    cb: (conversation: string, p: PermissionRequest) => void
  ): Promise<UnlistenFn> =>
    listen<PermissionRequest & { conversation: string }>(
      "acp://permission",
      (e) => cb(e.payload.conversation, e.payload)
    ),

  /**
   * A direct launch was refused, because a declared service already does it.
   *
   * The protocol doesn't let a refusal carry a message: the rule is written in
   * the situation, and this event exists to **tell the human**, who would
   * otherwise see a command fail for no visible reason.
   */
  onRedirect: (
    cb: (conversation: string, r: { serviceId: string; serviceName: string }) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; serviceId: string; serviceName: string }>(
      "acp://redirect",
      (e) => cb(e.payload.conversation, e.payload)
    ),

  /** The agent asks a question and waits: see the `ask` tool. */
  onAsk: (cb: (conversation: string, a: Ask) => void): Promise<UnlistenFn> =>
    listen<Ask & { conversation: string }>("acp://ask", (e) =>
      cb(e.payload.conversation, e.payload)
    ),

  answerAsk: (askId: number, answer: string, picked: number | null) =>
    invoke<void>("ask_answer", { askId, answer, picked }),

  onTurnEnd: (
    cb: (conversation: string, t: TurnEnd) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; turn: TurnEnd }>("acp://turn-end", (e) =>
      cb(e.payload.conversation, e.payload.turn)
    ),

  onClosed: (cb: (conversation: string) => void): Promise<UnlistenFn> =>
    listen<{ conversation: string }>("acp://closed", (e) =>
      cb(e.payload.conversation)
    ),
};
