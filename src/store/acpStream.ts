import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { acp, MAIN, type Ask, type PermissionRequest } from "../acp";
import { subscribe } from "../lib/subscribe";

/**
 * Le flux de l'agent, sorti de la conversation.
 *
 * Il vivait dans le composant `Conversation`, ce qui obligeait à y basculer
 * pour savoir ce qui se passe. Or la conversation ne doit pas être un passage
 * obligé : une tâche en cours doit pouvoir montrer **son** déroulé là où elle
 * est. D'où un état partagé, souscrit une seule fois.
 */

export type Entry =
  | {
      kind: "user";
      text: string;
      steering?: boolean;
      /**
       * La question à laquelle ce message répond, quand c'en est une réponse.
       *
       * Sans elle, « Le second » tout seul dans le déroulé ne veut plus rien
       * dire : la question a disparu avec le widget, et on relit un choix sans
       * savoir de quoi il s'agissait.
       */
      question?: string;
    }
  | {
      kind: "agent";
      text: string;
      /**
       * La commande qui a produit ce texte, quand c'en est une.
       *
       * Ce n'est **pas** une réponse : `/compact` réécrit la conversation,
       * `/context` en décrit l'état. Rendus comme un message ordinaire, ils
       * laissent croire que l'agent te parle alors qu'il rend un compte.
       *
       * On ne le devine pas — l'adaptateur n'émet aucun signal, le mot
       * « compact » n'apparaît même pas dans son code. On le **sait** : c'est
       * nous qui avons envoyé la commande.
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
       * Les modifications de fichier portées par l'appel.
       *
       * On les recevait depuis toujours — l'adaptateur les met dans le contenu
       * de l'appel, pour `Edit` comme pour `Write` — et on ne gardait que le
       * titre. Relire une modification à l'aveugle, en faisant confiance au nom
       * de l'outil, c'est exactement ce qu'on ne veut pas.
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

/** Extrait les modifications d'un contenu d'appel d'outil. */
function diffsOf(content: unknown): Diff[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (c): c is { type: string; path?: string; oldText?: string; newText?: string } =>
        !!c && typeof c === "object" && (c as { type?: string }).type === "diff"
    )
    .map((c) => ({
      path: String(c.path ?? ""),
      // `oldText` est nul pour une création : c'est un ajout entier, pas une
      // absence de donnée.
      oldText: c.oldText ?? "",
      newText: c.newText ?? "",
    }));
}

export type Status = "idle" | "starting" | "ready" | "busy" | "dead";

/** La commande dont on attend le résultat, s'il y en a une. */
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
   * Ce qu'on a écrit pendant qu'un tour tournait, et qui n'est pas encore parti.
   *
   * L'envoyer sur-le-champ l'insérait **au milieu** du texte en cours d'écriture :
   * on ne savait plus ce que l'agent avait lu avant, ni si sa suite répondait à
   * la question ou à la précédente. Un message attend son tour, visiblement,
   * puis part — ou part tout de suite si on interrompt.
   */
  queued: string[];
  /** La question posée par l'agent, tant qu'elle attend. */
  ask: Ask | null;
  /**
   * Le plan que l'agent tient lui-même.
   *
   * Il arrivait déjà dans le flux — `session/update` le pousse à chaque
   * révision — et on le jetait. C'est pourtant la seule vue sur ce qu'il compte
   * faire **avant** de l'avoir fait.
   */
  plan: { text: string; status: string }[];
  /** Le service vers lequel on vient de renvoyer l'agent, s'il y en a un. */
  redirect: { serviceId: string; serviceName: string } | null;
  error: string | null;
  /** Indice où le tour courant a commencé — pour n'afficher que lui. */
  turnStart: number;
  /** Nombre de tours envoyés et pas encore terminés. */
  inFlight: number;
  /** Ce que l'agent a dit au dernier tour. Le tour est auto-suffisant. */
  lastTurnText: string;
  /** Incrémenté à chaque fin de tour — sert de déclencheur fiable. */
  turnSeq: number;
  /** La session a été reprise plutôt que créée. */
  resumed: boolean;
  /** Des messages plus anciens ont été retirés de l'affichage. */
  trimmed: boolean;
  /**
   * Ce que l'agent dit savoir faire, tel qu'il l'annonce.
   *
   * On ne devine pas : proposer une commande qu'il ne comprend pas la lui
   * envoie en clair, et il répond à côté. C'est arrivé avec `/clear`.
   */
  commands: { name: string; description?: string }[];
  /** La commande dont le tour courant est le résultat. */
  commandTurn: string | null;
  /**
   * Ce qui se règle sur la session : le modèle, l'effort, le mode.
   *
   * **Annoncé par l'agent, jamais deviné.** Les niveaux d'effort dépendent du
   * modèle choisi, et changer de modèle peut les faire disparaître — lui seul
   * le sait, et il repousse la liste entière quand elle bouge.
   */
  config: ConfigOption[];
  /**
   * L'agent accepte-t-il qu'on lui glisse un mot dans son tour ?
   *
   * Annoncé par lui à l'initialisation. On ne le suppose pas : un adaptateur
   * plus ancien répondrait « méthode inconnue », et on aurait perdu le message.
   */
  canSteer: boolean;
}

export interface ConfigOption {
  id: string;
  name: string;
  currentValue?: string;
  options?: { value: string; name: string; description?: string }[];
}

/** On ne garde que ce qui se choisit : une option sans liste n'est pas un choix. */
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
 * Un état **par conversation**.
 *
 * Elles vivent côte à côte : trois colonnes, trois agents, trois déroulés. Rien
 * n'est partagé — c'est ce qui permet d'en ouvrir une n'importe où sans se
 * demander laquelle est « la bonne » (charte §2).
 */
const states = new Map<string, StreamState>();
const listeners = new Map<string, Set<() => void>>();
/** Le projet de chaque conversation — pour savoir où écrire son déroulé. */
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
 * Combien de messages une conversation garde à l'écran.
 *
 * Un long échange finissait par poser des milliers de nœuds dans la page, et
 * chaque morceau reçu les faisait tous recalculer — la frappe devient pâteuse
 * bien avant qu'on s'en aperçoive.
 *
 * On coupe donc par le haut, et sans regret : **on ne remonte presque jamais
 * si loin**, et surtout la conversation n'est pas ici. Elle est dans le fichier
 * de session, entière, relisible ; ce que la fenêtre montre n'est qu'une vue
 * sur sa fin.
 */
const MAX_ENTRIES = 250;

function set(key: string, patch: Partial<StreamState>) {
  const next = { ...stateOf(key), ...patch };

  // Fait ici plutôt qu'à chaque endroit qui écrit : il y en a cinq, et celui
  // qu'on oublierait serait précisément celui qui déborde.
  if (next.entries.length > MAX_ENTRIES) {
    const cut = next.entries.length - MAX_ENTRIES;
    next.entries = next.entries.slice(cut);
    // `turnStart` est un indice dans ce tableau : sans ce décalage, il
    // désignerait le mauvais message et le tour courant s'afficherait de
    // travers.
    next.turnStart = Math.max(0, next.turnStart - cut);
    next.trimmed = true;
  }

  states.set(key, next);
  listenersOf(key).forEach((l) => l());
}

/** Fusionne les morceaux successifs de même nature. */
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
          // Le marquage a lieu ici, à la source : le tour sait ce qu'il est,
          // et le rendu n'a plus rien à déduire du texte.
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
                    // Le diff arrive à la mise à jour, pas à l'appel : c'est
                    // seulement une fois l'écriture faite qu'on connaît l'avant.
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
        // Le tour est fini : ce qui viendra ensuite n'est plus le résultat de
        // la commande.
        commandTurn: null,
      });
      if (!t.ok) push(key, { kind: "error", text: String(t.error) });

      // La file part maintenant, et seulement maintenant. Après une
      // interruption aussi : c'est précisément ce qu'on attend d'un stop —
      // qu'il passe à la suite, pas qu'il perde ce qu'on a écrit.
      if (inFlight === 0) void streamOf(key).flush();

      // On sauvegarde à la fin d'un tour, pas à chaque morceau : une écriture
      // par tour suffit, et le flux reste fluide.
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

// ------------------------------------------------------------------ actions

/**
 * Les actions d'**une** conversation.
 *
 * On en fabrique une vue par identifiant plutôt qu'un singleton : c'est ce qui
 * permet à trois colonnes de vivre en parallèle sans se parler.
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

        // L'agent retrouve sa mémoire par `session/load`, mais ne rejoue pas
        // l'historique : on recharge notre propre copie du déroulé, sinon
        // l'écran est vide alors qu'il se souvient de tout.
        if (stateOf(key).entries.length === 0) {
          const saved = await invoke<Entry[]>("transcript_read", {
            projectId,
            conversation: key,
          });
          if (saved.length > 0) {
            set(key, { entries: saved, turnStart: saved.length });
          }
        }
        set(key, {
          status: "ready",
          resumed: Boolean(info?.resumed),
          // La réponse d'ouverture porte déjà les options : pas besoin d'une
          // requête de plus pour savoir quels modèles existent.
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
     * Envoie un tour. `steering` marque un message envoyé **pendant** qu'un
     * tour est en cours — il reste visible dans le déroulé, distingué, pour
     * qu'on sache en relisant qui a réorienté quoi.
     */
    async prompt(
      text: string,
      opts: {
        echo?: boolean;
        echoText?: string;
        steering?: boolean;
        /**
         * La commande, quand c'en est une. Sa présence vaut `bare` : elle part
         * seule, sans la situation en tête — et son résultat sera marqué.
         */
        command?: string;
      } = {}
    ) {
      wire();
      const projectId = projects.get(key);
      if (!projectId) throw new Error("conversation sans projet");

      // On n'interdit pas d'écrire pendant que l'agent démarre : on garde le
      // message et on ouvre la session avant de l'envoyer. Attendre est le
      // travail de la machine, pas celui de l'humain.
      const st = stateOf(key);

      // Un tour tourne : on met en file plutôt que de couper la parole. Le
      // message reste visible, on peut le retirer, et il part à la fin.
      if (st.inFlight > 0 && opts.echo !== false) {
        set(key, { queued: [...st.queued, text] });
        return;
      }

      if (st.status !== "ready" && st.status !== "busy") {
        await this.start(projectId);
      }

      if (opts.echo !== false) {
        // Une tâche envoie un prompt technique ; on affiche la demande humaine.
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
     * Attend la fin du tour courant et rend ce qui a été dit.
     *
     * On attend `inFlight === 0`, pas seulement un tour de plus : un message
     * envoyé en cours de route incrémenterait le compteur et ferait croire à
     * une fin. C'est le même piège que pour la clôture des tâches.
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
     * Glisse un message **dans le tour en cours**.
     *
     * Le vrai `_session/steering`, et non un second `session/prompt` : celui-là
     * empilait un tour derrière l'autre, ce qui n'est pas du tout la même
     * chose — c'est ce qu'on faisait en croyant faire ceci.
     *
     * Deux replis, et ils comptent autant que le chemin nominal. Si l'agent ne
     * l'annonce pas, ou s'il répond `promptRequired` — le tour s'est terminé
     * entre notre décision et l'arrivée du message —, on envoie normalement.
     * Rien ne se perd dans les deux cas.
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
          // Méthode inconnue, session morte : on retombe sur l'envoi normal.
        }
      }

      await this.prompt(text).catch(() => {});
    },

    /**
     * Change une option de session. La réponse **fait foi** : c'est l'agent qui
     * décide de ce qui reste disponible, et choisir un modèle peut retirer les
     * niveaux d'effort.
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

    /** Le processus n'est qu'un cache : on le tue sans rien perdre. */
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
     * Répond à la question de l'agent. Il attend vraiment — le fil de l'outil
     * est bloqué — donc on la retire tout de suite : la voir traîner après coup
     * laisserait croire qu'elle est encore ouverte.
     */
    answerAsk(text: string, picked: number | null = null) {
      const a = stateOf(key).ask;
      if (!a) return;
      set(key, { ask: null });
      // La réponse entre dans le déroulé comme un message : sans ça elle
      // disparaît avec la question, et en relisant on ne sait plus ce qui a
      // été tranché.
      push(key, { kind: "user", text, question: a.question });
      void acp.answerAsk(a.askId, text, picked);
    },

    /**
     * Envoie ce qui attendait, en un seul tour.
     *
     * Groupé plutôt qu'un tour par message : deux phrases écrites coup sur coup
     * forment une seule intention — « fais X », « en fait plutôt Y » — et les
     * séparer ferait travailler l'agent sur la première pour rien.
     */
    async flush() {
      const pending = stateOf(key).queued;
      if (!pending.length) return;
      set(key, { queued: [] });
      await this.prompt(pending.join("\n\n")).catch(() => {});
    },

    /** Retire un message de la file avant qu'il ne parte. */
    unqueue: (i: number) =>
      set(key, { queued: stateOf(key).queued.filter((_, n) => n !== i) }),

    /**
     * Vide le déroulé **et le fichier**. Ne l'effacer qu'en mémoire le ferait
     * réapparaître au prochain démarrage : on aurait effacé pour rien.
     */
    /**
     * Pose un déroulé de départ — la fin d'une session reprise.
     *
     * L'agent retrouve sa mémoire par `session/load` mais ne rejoue rien :
     * sans ça, on reprend un fil et l'écran reste vide alors qu'il se souvient
     * de tout.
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
     * Repartir de zéro, pour de bon.
     *
     * On vide le déroulé **et son fichier**, et on demande une nouvelle
     * session : l'adaptateur ne comprend pas `/clear`, donc l'oubli côté agent
     * passe par là et pas par un message qu'il prendrait pour une question.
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

/** La conversation par défaut — celle des tâches et des questions ponctuelles. */
export const stream = streamOf(MAIN);

// -------------------------------------------------------------------- hook

export function useAcpStream(key: string = MAIN): StreamState {
  return useSyncExternalStore(
    (l) => {
      listenersOf(key).add(l);
      return () => listenersOf(key).delete(l);
    },
    () => stateOf(key)
  );
}
