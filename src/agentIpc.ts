import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Repo } from "./components/CommitConfirm";

/**
 * Ce que l'agent dit pendant qu'il travaille, **dans notre format** — celui de
 * la brique `agents` (`crates/agents/src/event.rs`). Claude comme Codex y sont
 * traduits côté Rust : ici, personne ne sait lequel parle.
 */
export type AgentEvent =
  | { kind: "text"; text: string; turnId?: string; spontaneous?: boolean }
  | { kind: "thought"; text: string }
  | ({ kind: "tool" } & ToolEvent)
  | { kind: "compaction"; state: "running" | "done" | "failed"; reason?: string }
  | { kind: "plan"; entries: { text: string; status: string }[] }
  | { kind: "config"; options: unknown }
  | { kind: "commands"; commands: { name: string; description?: string }[] }
  | { kind: "usage"; used: number; size: number; cost?: number };

/** Un appel d'outil, annoncé ou mis à jour : seuls les champs présents changent. */
export interface ToolEvent {
  id: string;
  title?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  brief?: string;
  said?: string;
  input?: string;
  agent?: string;
  /** Une commande shell : on regarde git avant et après. */
  shell?: boolean;
  /** L'outil MCP appelé, serveur et nom séparés. */
  mcp?: { server: string; tool: string };
  diffs?: { path: string; oldText?: string; newText?: string; patch?: string }[];
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface PermissionRequest {
  requestId: number;
  title: string;
  /** La commande shell en jeu, quand c'en est une. */
  command?: string;
  options: PermissionOption[];
}

/** Un champ du formulaire qu'un serveur MCP demande de remplir. Le sous-ensemble
 *  de JSON Schema que permet l'élicitation : des primitives, et des listes de
 *  choix. */
export interface ElicitationField {
  type?: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  enumNames?: string[];
  oneOf?: { const: string; title?: string }[];
  items?: { enum?: string[]; anyOf?: { const: string; title?: string }[] };
}

/** Un serveur MCP qui demande quelque chose à l'humain — souvent une simple
 *  confirmation avant un geste destructeur. */
export interface ElicitationRequest {
  requestId: number;
  /** Ce qu'il faut renvoyer pour dire oui, quand un oui suffit (côté Rust,
   *  `affirmative`) ; `null` pour un formulaire à remplir. */
  affirmative?: Record<string, unknown> | null;
  params: {
    mode?: string;
    message?: string;
    requestedSchema?: {
      properties?: Record<string, ElicitationField>;
      required?: string[];
    };
  };
}

export type ElicitationAction = "accept" | "decline" | "cancel";

export interface Ask {
  askId: number;
  question: string;
  options: { label: string; hint?: string }[];
  /** Présent quand l'agent propose un plan (outil `plan`) : `question` en
   *  est alors le titre. Voir `PlanCard`. */
  plan?: Plan | null;
  /** Présent quand l'agent demande à publier (outil `push`) : le dépôt, déjà
   *  vérifié côté Rust, et sa raison. Voir `PushConfirm`. */
  push?: { repo: Repo; why: string } | null;
}

export interface Plan {
  steps: string[];
  skip: string[];
  choices: { question: string; options: string[] }[];
}

/**
 * A readable line out of whatever failed.
 *
 * `error` is `unknown` because it genuinely is: the adapter hands back the
 * JSON-RPC error object **verbatim** — `{code, message, data}` — while a
 * timeout on our side and a rejected `invoke` both hand back a plain string.
 * Three shapes, one field.
 *
 * `String()` covered two of the three and gave `[object Object]` on the one
 * that matters, which is exactly the moment a person needs to read something.
 * An error nobody can read is worse than no error: it says something broke and
 * refuses to say what.
 *
 * The last resort is `JSON.stringify`, not a shrug: an ugly line still carries
 * the code and the reason, and this is the boundary where we stop knowing.
 */
export const errorText = (e: unknown): string => {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; data?: { details?: unknown } };
    // The detail is what the agent actually said; the message is the category.
    const detail = typeof o.data?.details === "string" ? o.data.details : "";
    if (typeof o.message === "string") {
      return detail && detail !== o.message ? `${o.message} — ${detail}` : o.message;
    }
    if (detail) return detail;
  }
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
};

/** Ce qu'un tour a consommé, ce tour-là. `input` exclut ce qui vient du cache. */
export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TurnEnd {
  remaining?: number;
  spontaneous?: boolean;
  ok: boolean;
  stopReason?: string;
  usage?: TurnUsage;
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

/**
 * Un message d'humain, tel qu'il entre dans le déroulé.
 *
 * Les champs de l'entrée `user` de `agentStream`, sans le `kind` que le
 * destinataire remet. Décrit ici plutôt qu'importé de là-bas : cette couche ne
 * dépend d'aucune autre, et c'est ce qui lui permet d'être la seule à parler
 * d'événements.
 */
export interface Said {
  text: string;
  steering?: boolean;
  /** Tapé sur le téléphone, et arrivé par le pont (`store/bridge.ts`). */
  phone?: boolean;
  /** Déposé par l'assistant vocal (`supabase/functions/voice`), qui reformule. */
  voice?: boolean;
  /** Écrit par quelqu'un d'autre que la personne qui tient ce poste : un
   *  membre d'une organisation à qui le projet est ouvert. Son nom. */
  by?: string;
  question?: string;
  command?: string;
}

/**
 * Cette webview, pour ne pas s'écouter parler.
 *
 * À la demande et retenue ensuite : au chargement du module, rien ne garantit
 * que la webview soit déjà là.
 */
let me = "";
const label = () => {
  if (!me) me = getCurrentWebview().label;
  return me;
};

export const agentIpc = {
  start: (projectId: string, conversation: string) =>
    invoke<Record<string, unknown>>("agent_start", {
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
  ) => invoke<void>("agent_prompt", { projectId, conversation, text, bare }),

  cancel: (projectId: string, conversation: string) =>
    invoke<void>("agent_cancel", { projectId, conversation }),

  stop: (projectId: string, conversation: string) =>
    invoke<void>("agent_stop", { projectId, conversation }),

  /** A new session: this is the real “start over”. */
  reset: (projectId: string, conversation: string) =>
    invoke<void>("agent_reset", { projectId, conversation }),

  respondPermission: (
    projectId: string,
    conversation: string,
    requestId: number,
    optionId: string | null
  ) =>
    invoke<void>("agent_respond_permission", {
      projectId,
      conversation,
      requestId,
      optionId,
    }),

  respondElicitation: (
    projectId: string,
    conversation: string,
    requestId: number,
    action: ElicitationAction,
    content: Record<string, unknown> | null
  ) =>
    invoke<void>("agent_respond_elicitation", {
      projectId,
      conversation,
      requestId,
      action,
      content,
    }),

  onElicitation: (
    cb: (conversation: string, e: ElicitationRequest) => void
  ): Promise<UnlistenFn> =>
    listen<ElicitationRequest & { conversation: string }>("agent://elicitation", (e) =>
      cb(e.payload.conversation, e.payload)
    ),

  /** Une confirmation d'outil acceptée d'office (réglage `confirmations`). */
  onAutoConfirmed: (
    cb: (conversation: string, message: string) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; message: string }>("agent://auto-confirmed", (e) =>
      cb(e.payload.conversation, e.payload.message)
    ),

  onElicitationDone: (
    cb: (conversation: string, requestId: number) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; requestId: number }>(
      "agent://elicitation-done",
      (e) => cb(e.payload.conversation, e.payload.requestId)
    ),

  onEvent: (
    cb: (conversation: string, e: AgentEvent) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; event: AgentEvent }>("agent://event", (e) =>
      cb(e.payload.conversation, e.payload.event)
    ),

  onPermission: (
    cb: (conversation: string, p: PermissionRequest) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; request: PermissionRequest }>(
      "agent://permission",
      (e) => cb(e.payload.conversation, e.payload.request)
    ),

  /**
   * Le fil vient de changer de fournisseur (un modèle Codex choisi sur un fil
   * Claude, ou l'inverse) : sa session est neuve, ses réglages aussi.
   */
  onSwitched: (
    cb: (conversation: string, info: Record<string, unknown>) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; info: Record<string, unknown> }>("agent://switched", (e) =>
      cb(e.payload.conversation, e.payload.info)
    ),

  /** Une permission vient d'être répondue — ici, dans une autre vue, ou depuis
   *  le téléphone. */
  onPermissionDone: (
    cb: (conversation: string, requestId: number) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; requestId: number }>(
      "agent://permission-done",
      (e) => cb(e.payload.conversation, e.payload.requestId)
    ),

  /** Les réglages d'un fil — modèle, effort —, tels que l'agent les a rendus
   *  à l'ouverture ou après un choix, d'ici ou du téléphone. */
  onConfig: (
    cb: (conversation: string, configOptions: unknown) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; configOptions: unknown }>("agent://config", (e) =>
      cb(e.payload.conversation, e.payload.configOptions)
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
      "agent://redirect",
      (e) => cb(e.payload.conversation, e.payload)
    ),

  /** The agent asks a question and waits: see the `ask` tool. */
  onAsk: (cb: (conversation: string, a: Ask) => void): Promise<UnlistenFn> =>
    listen<Ask & { conversation: string }>("agent://ask", (e) =>
      cb(e.payload.conversation, e.payload)
    ),

  /** `false` : l'attente de l'agent avait expiré, la réponse n'est pas partie. */
  answerAsk: (askId: number, answer: string, picked: number | null) =>
    invoke<boolean>("ask_answer", { askId, answer, picked }),

  /**
   * Une question tranchée — ici, dans une autre fenêtre, ou au téléphone.
   * Chaque fenêtre retire son encadré, et le pont efface la ligne de `asks`.
   * Sans l'étiquette d'`agentIpc.said` : celle qui répond s'entend aussi, et c'est
   * sans conséquence — l'encadré est déjà parti.
   */
  askDone: (conversation: string, askId: number) =>
    emit("agent://ask-done", { conversation, askId }),

  onAskDone: (cb: (conversation: string, askId: number) => void): Promise<UnlistenFn> =>
    listen<{ conversation: string; askId: number }>("agent://ask-done", (e) =>
      cb(e.payload.conversation, e.payload.askId)
    ),

  /**
   * A turn has just gone out — from **any** window.
   *
   * The end was already broadcast; the start wasn't, so a second webview on
   * the same thread (the workshop pane, while the preview drives it) said
   * "ready" for the whole turn. The sender doesn't need this event; the
   * others have nothing else.
   */
  onTurnStart: (cb: (conversation: string, spontaneous: boolean) => void): Promise<UnlistenFn> =>
    listen<{ conversation: string; spontaneous?: boolean }>("agent://turn-start", (e) =>
      cb(e.payload.conversation, !!e.payload.spontaneous)
    ),

  onTurnEnd: (
    cb: (conversation: string, t: TurnEnd) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; turn: TurnEnd }>("agent://turn-end", (e) =>
      cb(e.payload.conversation, e.payload.turn)
    ),

  /**
   * Un processus d'agent vient de fermer sa sortie.
   *
   * `epoch` le nomme, lui, et pas la conversation : voir `Agent::epoch` côté
   * Rust. Un fil en voit plusieurs, et celui qui meurt n'est pas toujours celui
   * qui parle — l'appelant compare avec le numéro que `start` lui a rendu.
   * `current` tranche mieux encore quand il est là : Rust sait si ce processus
   * avait déjà été remplacé, la fenêtre pas toujours (voir `CURRENT`).
   */
  onClosed: (
    cb: (conversation: string, epoch: number, current?: boolean) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; epoch?: number; current?: boolean }>(
      "agent://closed",
      (e) => cb(e.payload.conversation, e.payload.epoch ?? 0, e.payload.current)
    ),

  /**
   * Ce qu'un humain vient de dire, porté aux autres vues du même fil.
   *
   * **Le seul événement d'une conversation qui ne vienne pas de l'agent.** Tout
   * le reste — texte, pensées, appels d'outils, fin de tour — remonte de Rust
   * et arrive donc dans toutes les webviews à la fois. Le message de l'humain,
   * lui, naît là où il a été tapé et n'en sortait pas.
   *
   * Ce que ça donnait dans la seconde vue : sa dernière entrée restait la
   * réponse précédente, alors la réponse suivante s'y fondait — deux réponses
   * dans une seule bulle, la question disparue entre les deux (la fusion vit
   * dans `push`, côté `agentStream`). Le fil ne voulait plus rien dire, et il
   * n'était pourtant pas abîmé : le fichier, lui, était intact.
   *
   * Même famille que `onTurnStart` juste au-dessus, et même raison — une vue
   * qui suit sans piloter n'apprend que ce qu'on lui dit.
   */
  said: (conversation: string, said: Said) =>
    emit("agent://said", { conversation, from: label(), said }),

  onSaid: (
    cb: (conversation: string, said: Said) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; from: string; said: Said }>(
      "agent://said",
      (e) => {
        // L'émettrice s'entend elle-même : elle a déjà posé le message avant
        // d'appeler. Par l'étiquette plutôt que par un registre de messages en
        // vol — il n'y a rien à tenir à jour, donc rien à désynchroniser.
        if (e.payload.from === label()) return;
        cb(e.payload.conversation, e.payload.said);
      }
    ),
};
