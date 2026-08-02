import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** Une notification brute de l'agent, retransmise telle quelle par Rust. */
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
  /** Ce que l'agent a dit pendant le tour — le tour est auto-suffisant. */
  text?: string;
}

/**
 * La conversation par défaut d'un projet.
 *
 * Tout ce qui n'est pas une colonne — une tâche lancée depuis l'atelier, une
 * question posée sur un log — parle à celle-là.
 */
export const MAIN = "main";

/**
 * À quoi sert un fil.
 *
 * `MAIN` porte les exécutions — résolution de tâche, séance, question posée sur
 * un log. Ça ressemble à une conversation, mais ça n'en est pas une : personne
 * n'y répond, et on n'y revient jamais. Les colonnes, elles, sont de vrais
 * échanges. La distinction se décide **ici**, par construction, plutôt que de
 * demander à chaque appelant de la déclarer — il oublierait.
 */
const kindOf = (conversation: string) =>
  conversation === MAIN ? "work" : "conversation";

/**
 * Un agent **par conversation**.
 *
 * Chaque message porte donc sa destination, et chaque événement dit d'où il
 * vient : sans ça, trois colonnes afficheraient le même déroulé.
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
   * `bare` envoie le texte seul, sans la situation en tête. Réservé aux
   * commandes : elles ne sont reconnues qu'en début de message.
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

  /** Nouvelle session : c'est le vrai « repartir de zéro ». */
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
   * Un lancement direct a été refusé, parce qu'un service déclaré le fait déjà.
   *
   * Le protocole ne laisse pas un refus porter de message : la règle est écrite
   * dans la situation, et cet évènement sert à le **dire à l'humain**, qui sinon
   * verrait une commande échouer sans raison visible.
   */
  onRedirect: (
    cb: (conversation: string, r: { serviceId: string; serviceName: string }) => void
  ): Promise<UnlistenFn> =>
    listen<{ conversation: string; serviceId: string; serviceName: string }>(
      "acp://redirect",
      (e) => cb(e.payload.conversation, e.payload)
    ),

  /** L'agent pose une question et attend : voir l'outil `ask`. */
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
