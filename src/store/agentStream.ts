import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  agentIpc,
  errorText,
  MAIN,
  type Ask,
  type ElicitationAction,
  type ElicitationRequest,
  type AgentEvent,
  type PermissionRequest,
  type Said,
  type ToolEvent,
} from "../agentIpc";
import { translate } from "../i18n";
import { subscribe } from "../lib/subscribe";
import { isCrew } from "../lib/crew";
import { COLD_TTL } from "../lib/compactRule";
import { planSpent } from "./plan";
import { CatchUp } from "../lib/catchUp";

/**
 * The agent's stream, taken out of the conversation.
 *
 * It lived in the `Conversation` component, which forced you to switch there
 * to know what was happening. Yet the conversation must not be a compulsory
 * stop: a running task must be able to show **its** transcript where it is.
 * Hence a shared state, subscribed once.
 */

/**
 * Pourquoi un compactage est parti sans que personne le demande.
 *
 * **Le fait, pas la phrase.** Le transcrit se relit — et se relit dans la
 * langue du moment, qui n'est pas forcément celle du jour où la ligne a été
 * écrite. Une phrase rangée ici serait figée en français dans une interface
 * passée à l'anglais. On garde donc les deux règles de `store/compact` telles
 * qu'elles ont tranché, et la ligne les dit au moment où on la regarde.
 *
 * `n` porte la mesure qui a déclenché : des **minutes** de silence pour
 * `idle`, des **jetons** pour `size`. C'est le seuil réglé, pas le relevé
 * exact — le seuil est ce qui explique, le relevé n'est que l'instant où on
 * l'a franchi.
 */
export type Auto = { why: "idle" | "size"; n: number };

export type Entry =
  | {
      kind: "user";
      text: string;
      steering?: boolean;
      /** Écrit depuis le téléphone. Pas relu depuis le disque : le signe ne
       *  vit que le temps de la session. */
      phone?: boolean;
      /** Déposé par l'assistant vocal : un badge, rien dans le texte. */
      voice?: boolean;
      /** Écrit par un membre invité, pas par la personne du poste : son nom. */
      by?: string;
      /**
       * The question this message answers, when it is an answer to one.
       *
       * Without it, “The second one” alone in the transcript means nothing any
       * more: the question disappeared with the widget, and you re-read a
       * choice without knowing what it was about.
       */
      question?: string;
      /**
       * The command this message is, when it is one.
       *
       * Same fact as on the agent's reply, on the other side of the exchange:
       * we sent it, so we know it — and knowing it is what separates
       * `/compact focus on the API` from a sentence starting with a slash.
       * Absent on a transcript read back from disk, where `lib/commands`
       * recognises the bare form on its own.
       */
      command?: string;
    }
  | {
      kind: "agent";
      text: string;
      turnId?: string;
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
       * The one value the title left out — a path, a pattern, a command.
       *
       * “Find”, “Read File”: the adapter builds its title from the input, and
       * when the call is announced the input hasn't finished streaming. It
       * sends a refined one afterwards, which we now take — but some tools
       * simply have no argument in their title. Re-reading a turn and finding
       * six rows saying “Read File” tells you nothing about what was read.
       */
      brief?: string;
      /**
       * What the agent says the call is for, when it says so — the
       * `description` Claude Code's Bash tool asks for on every command.
       *
       * “List relevant brochure pages” reads; `cd …; find pages/sites/…`
       * has to be deciphered. So it takes the row, and the command stays in
       * the fold for whoever wants to check it.
       */
      said?: string;
      /** Everything it was called with, for the fold. */
      input?: string;
      /**
       * The kind of subagent this call spawned, when it spawns one.
       *
       * Claude Code launches subagents on its own — its `Task`/`Agent` tool,
       * which never passes through us. It reaches us as an ordinary tool call,
       * folded in with the reads and the greps, and a turn that spends two
       * minutes inside one looked like a turn doing nothing.
       *
       * Read from `subagent_type` in the call's input rather than from the
       * tool's name: it's the field that says a subagent, and it survives the
       * tool being renamed — the adapter already handles two names for it.
       */
      agent?: string;
      /**
       * The file changes carried by the call.
       *
       * We'd been receiving them all along — the adapter puts them in the
       * call's content, for `Edit` as for `Write` — and we kept only the
       * title. Re-reading a change blind, trusting the tool's name, is exactly
       * what we don't want.
       */
      diffs?: Diff[];
      /** L'outil MCP appelé, quand c'en est un : serveur et nom séparés. */
      mcp?: { server: string; tool: string };
    }
  | { kind: "service"; serviceId: string }
  /** Une confirmation d'outil acceptée d'office — le projet a dit de ne pas
   *  demander (`confirmations` = `auto`). La trace de ce qui a été dit oui. */
  | { kind: "confirmed"; text: string }
  | {
      /**
       * Un commit écrit par une commande de l'agent.
       *
       * Constaté dans git, pas lu dans la commande : voir `watchGit`. `repo`
       * est vide pour le dépôt racine. `hash` est entier — c'est lui qu'on
       * compare aux push.
       */
      kind: "commit";
      repo: string;
      hash: string;
      subject: string;
      files: number;
    }
  | {
      /** La branche suivie a reçu ces commits. Même constat que `commit`. */
      kind: "push";
      repo: string;
      upstream: string;
      hashes: string[];
    }
  | {
      /**
       * A compaction: the agent rewrote what it remembers.
       *
       * Its own kind, and not a message, because it is not one — nobody spoke.
       * It is something that **happened to the conversation**, and the only
       * event of that sort we have: above this line the agent no longer holds
       * the words, only a summary of them. That is worth a seam.
       */
      kind: "compact";
      state: "running" | "done" | "failed";
      reason?: string;
      /**
       * What the agent kept, when it hands it back.
       *
       * A manual `/compact` streams the summary it just wrote; the automatic
       * one says nothing. So the line carries it when there is one, folded —
       * it is the very thing the conversation now remembers in place of what
       * was said, and that's worth being able to open.
       */
      summary?: string;
      /** Absent quand un humain l'a demandé. Voir `Auto`. */
      auto?: Auto;
    }
  | {
      /**
       * Une commande longue, lancée depuis ce fil.
       *
       * Elle a sa place dans le transcrit pour une raison qu'aucune barre
       * d'outils ne remplace : **elle a un moment**. Six messages plus tard, ce
       * qu'on cherche n'est pas « quelles commandes ont tourné aujourd'hui »
       * mais « à cet endroit-là de la discussion, j'ai lancé quoi » — et seule
       * la conversation garde l'ordre des choses.
       *
       * `code` est le code de sortie. `null` quand elle a été arrêtée à la
       * main : elle est finie, mais aucun nombre ne la décrit honnêtement.
       */
      kind: "run";
      id: string;
      name: string;
      state: "running" | "done" | "failed";
      code?: number;
      /**
       * On est allé voir sa sortie.
       *
       * C'est ce qui la retire du bandeau au-dessus du champ de saisie : une
       * commande finie y attend qu'on la lise, et la lire est ce qui la range.
       * Sans ce drapeau le bandeau grandirait à chaque commande de la journée,
       * et une liste qui ne se vide jamais cesse d'être lue.
       */
      seen?: boolean;
    }
  | {
      /**
       * A conversation opened **beside** this one, and still running.
       *
       * The row is the whole point of a fork. Work sent somewhere you can't see
       * is work you'll never learn finished — so the thread that ordered it
       * keeps a mark, the mark says where it stands, and clicking it goes
       * there. Everything the fork produces stays in its own tab; what comes
       * back here is one line.
       *
       * Its state is not the fork's opinion of itself: it's whether its thread
       * is busy. A fork has no way of declaring victory that we'd be right to
       * trust, and a turn that ends is a fact.
       */
      kind: "fork";
      /** The conversation. Serves as identity and as the click target. */
      id: string;
      title: string;
      state: "running" | "done" | "failed";
      reason?: string;
    }
  | {
      kind: "error";
      text: string;
      /**
       * Ce que le tour devait traiter, quand il n'a **rien** produit.
       *
       * Un tour peut échouer après avoir écrit la moitié d'une réponse : le
       * renvoyer referait le travail déjà fait. Celui-ci n'a rien écrit du
       * tout — le message est parti, il n'est rien revenu — et le seul recours
       * était de le retaper.
       *
       * On ne devine pas ce cas dans le texte de l'erreur : les diagnostics de
       * Claude Code changent avec ses versions. On le **constate** — le tour
       * s'est terminé en échec et n'a rien dit — ce qui est un fait de chez
       * nous, vrai quelle qu'en soit la cause.
       */
      resend?: string;
      /**
       * Le tour n'a rien produit, **mais le message est bien arrivé**.
       *
       * Ce cas-là se devine dans le texte, et pour une fois c'est justifié : il
       * se reconnaît à `result_type=user`, qui dit littéralement que la
       * conversation se termine sur un message de l'humain. L'agent l'a reçu —
       * vérifié en le lui demandant, il en récitait le contenu — il n'a
       * simplement pas ouvert de tour pour y répondre.
       *
       * La distinction n'est pas cosmétique : proposer « renvoyer » ici fait
       * **dire deux fois** la même chose, et annoncer « ton message n'a pas eu
       * de réponse » est faux. Ce qui manque n'est pas le message, c'est le
       * tour — alors on le relance.
       *
       * D'où la rareté de cette entrée : tant que la relance fait son travail,
       * il n'y a rien à signaler et rien n'est écrit. On n'arrive ici qu'une
       * fois la relance tentée sans succès, quand plus rien d'automatique ne
       * viendra reprendre le message.
       */
      delivered?: boolean;
      /**
       * Le dernier tour a été coupé (l'application ou l'agent est tombé
       * pendant qu'il tournait). Rien ne le reprend tout seul : un bouton
       * « Reprendre » rouvre un tour quand l'humain le décide.
       */
      cutOff?: boolean;
    };

export interface Diff {
  path: string;
  oldText: string;
  newText: string;
  /**
   * Un patch unifié, quand le fournisseur ne donne que lui (Codex, pour une
   * modification) : l'avant et l'après sont alors vides.
   */
  patch?: string;
}

/** Les changements d'un appel, dans la forme du fil. */
function diffsOf(diffs: ToolEvent["diffs"]): Diff[] {
  return (diffs ?? []).map((d) => ({
    path: d.path,
    oldText: d.oldText ?? "",
    newText: d.newText ?? "",
    ...(d.patch ? { patch: d.patch } : {}),
  }));
}

export type Status = "idle" | "starting" | "ready" | "busy" | "dead";

/** The command whose result we're waiting for, if there is one. */
export interface Usage {
  /** Occupancy and window, as the agent last reported them. */
  used?: number;
  size?: number;
  /** The **conversation's** total, in dollars. The agent counts it, we don't. */
  cost?: number;

  /**
   * Input tokens over the whole conversation, split three ways.
   *
   * Summed turn by turn on our side because nobody else does it: the agent
   * reports each turn's tally and moves on. It's the only way to say what
   * share of the input was read from cache rather than paid fresh — which is
   * the thesis of this whole tool, and until now was only visible per project
   * in the usage screen, never for the thread you're actually in.
   *
   * Anthropic's accounting: `input` excludes what was cached, so the total
   * input is the three added together. Same rule as `usage.rs`.
   */
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  /** How many turns those numbers add up. */
  turns?: number;

  /**
   * When we last heard from this thread, in epoch milliseconds.
   *
   * Written beside the tally rather than kept apart, because it dates *these*
   * numbers: a weight without the moment it was taken can't be read. And it
   * answers a second question at the same time — the prompt cache holds an
   * hour, refreshed by every call, so the age of this stamp **is** the thread's
   * temperature. Past the hour, the next message rewrites the whole prefix at
   * write price; a cold thread of 600 000 costs twenty times a warm one.
   *
   * It is what we saw, not what happened: a session driven from somewhere else
   * would move without us. Ours is the only window that talks to it, so the two
   * coincide today — but a reader that says “cold” must be ready to be wrong
   * rather than insist.
   */
  at?: number;

  /**
   * Le dernier tour fini était un `/compact`, et aucun tour normal n'a suivi.
   *
   * `used` ne le sait pas : un compactage ne renvoie pas de décompte, si bien
   * que le poids d'avant la coupe reste affiché jusqu'au tour suivant. Le
   * balayage relisait ce poids, le trouvait encore au-dessus du seuil, et
   * relançait `/compact` chaque minute — un résumé du résumé, puis dix « Not
   * enough messages to compact » d'affilée. Tant que ce drapeau tient, il n'y a
   * rien de neuf à compacter. Un tour normal qui finit l'éteint.
   */
  compacted?: boolean;
}

export interface StreamState {
  status: Status;
  entries: Entry[];
  usage: Usage;
  permission: PermissionRequest | null;
  /** Un serveur MCP qui attend une réponse de l'humain. Le serveur est
   *  suspendu dessus, comme pour une permission. */
  elicitation: ElicitationRequest | null;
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
  /**
   * **`dead` dit que le processus n'est plus là, pas que quelque chose a
   * cassé.** La plupart des fins sont normales : on l'a arrêté, une tâche
   * finie le coupe, le poste recycle les agents au repos. Seules deux sont des
   * pannes — le démarrage qui échoue, et le processus qui meurt en plein tour.
   * C'est ce drapeau qui les distingue, et c'est sur lui, pas sur `status`,
   * que l'affichage décide du rouge. Toujours `false` hors de `dead`.
   */
  failed: boolean;
  /** Index where the current turn started — so we only show that one. */
  turnStart: number;
  /** Number of turns sent and not yet finished. */
  inFlight: number;
  /**
   * When the **first** turn still in flight went out. `0` when nothing runs.
   *
   * The first, not the last: a message queued into a running turn must not
   * restart the count, or the screen would say four seconds when it has been
   * waiting for two minutes — which is the one number that matters here.
   */
  busySince: number;
  /** What the agent said in the last turn. The turn is self-sufficient. */
  lastTurnText: string;
  /** Bumped at the end of every turn — a reliable trigger. */
  turnSeq: number;
  /**
   * Bumped when a turn ends **and nothing takes over**: c'est à l'humain.
   *
   * `turnSeq` ne suffit pas pour ça. Un tour finit aussi quand un autre est
   * encore en vol, quand la file part dans la foulée, quand on relance un tour
   * resté sans réponse, ou quand c'est un fork qui se tait — et dans aucun de
   * ces cas quelqu'un n'attend l'humain. Le dire ici, où ces quatre cas sont
   * lisibles, plutôt que de les redeviner dans chaque vue.
   */
  handed: number;
  /** The session was resumed rather than created. */
  resumed: boolean;
  /** Older messages have been removed from the display. */
  trimmed: boolean;
  /**
   * Combien d'entrées ont quitté le haut du fil depuis le début.
   *
   * Un décalage, pas un décompte : `dropped + i` est le rang **absolu** de la
   * i-ème entrée affichée, et ce rang ne bouge plus jamais. C'est ce qui manque
   * au fil pour se dessiner sans s'effondrer — une fois le plafond atteint,
   * chaque jeton reçu retire une entrée en tête et décale tous les indices, si
   * bien que des clés par indice désignaient à chaque fois autre chose : React
   * remontait le transcrit entier, les plis ouverts se refermaient et tous les
   * messages repassaient par Markdown.
   *
   * Aucune identité par entrée là-dedans, et c'est voulu : le transcrit est
   * écrit sur disque, y ajouter un champ demanderait de le migrer pour une
   * information que la position donne déjà.
   */
  dropped: number;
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

/**
 * Un appel à l'un des outils de service de l'atelier (`service_start`,
 * `service_stop`, `service_restart`) : il devient une ligne de service, pas un
 * outil. Reconnu par son serveur MCP et son nom, que la brique `agents` sépare
 * quel que soit le fournisseur.
 */
const SERVICE_TOOLS = new Set(["service_start", "service_stop", "service_restart"]);
const isServiceCall = (t: ToolEvent): boolean =>
  t.mcp?.server === "better-vibes" && SERVICE_TOOLS.has(t.mcp.tool);

interface Marks {
  at: number;
  repos: unknown[];
}
type Move =
  | { kind: "commit"; repo: string; hash: string; subject: string; files: number }
  | { kind: "push"; repo: string; upstream: string; hashes: string[] };

/**
 * Un push vient d'avoir lieu, d'où qu'il vienne : les commits affichés
 * relisent leur état.
 */
export const GIT_PUSHED = "bv:git-pushed";

/** Où en était git avant chaque commande shell en cours, par appel. */
const gitMarks = new Map<string, Promise<Marks | null>>();

/**
 * Ce qu'une commande de l'agent a fait à l'historique.
 *
 * **On regarde git, pas la commande** : un commit se fait en dix syntaxes, et
 * deux refs relues avant et après les disent toutes. La marque est posée dès
 * qu'on sait que l'appel est une commande — avant qu'elle tourne — et relue
 * quand elle a fini, réussie ou non : une commande peut committer puis échouer.
 *
 * Une autre conversation qui commit pendant la même commande lui serait
 * attribuée : rien dans git ne dit qui a écrit un commit.
 */
function watchGit(key: string, id: string, shell: boolean, status: string) {
  const projectId = projects.get(key);
  if (!projectId || !id) return;
  const over = status === "completed" || status === "failed";
  if (!gitMarks.has(id)) {
    if (over || !shell) return;
    gitMarks.set(
      id,
      invoke<Marks>("git_mark", { projectId }).catch(() => null)
    );
    return;
  }
  if (!over) return;
  const before = gitMarks.get(id)!;
  gitMarks.delete(id);
  void before.then(async (marks) => {
    if (!marks) return;
    const moves = await invoke<Move[]>("git_moves", { projectId, before: marks }).catch(
      () => [] as Move[]
    );
    for (const m of moves) push(key, m);
    if (moves.length) void persist(key, stateOf(key).entries);
    if (moves.some((m) => m.kind === "push")) window.dispatchEvent(new Event(GIT_PUSHED));
  });
}

const EMPTY: StreamState = {
  status: "idle",
  entries: [],
  usage: {},
  permission: null,
  elicitation: null,
  queued: [],
  ask: null,
  plan: [],
  redirect: null,
  error: null,
  failed: false,
  turnStart: 0,
  inFlight: 0,
  busySince: 0,
  lastTurnText: "",
  turnSeq: 0,
  handed: 0,
  resumed: false,
  trimmed: false,
  dropped: 0,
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
/**
 * Turns this webview sent and whose `turn-start` hasn't come back yet.
 *
 * The event is broadcast to every window, sender included. The sender already
 * counted its turn in `prompt()` — without this ledger it would count it
 * twice; with it, only turns **another** window launched mark this one busy.
 */
const localStarts = new Map<string, number>();
/**
 * Conversations dont l'agent n'a plus la bonne liste d'outils, et qui
 * travaillaient quand on l'a appris. On les reconstruit à la fin de leur tour :
 * couper au milieu ferait perdre le travail en cours pour un réglage.
 */
const restale = new Set<string>();
/**
 * Conversations qu'on coupe **exprès**. Leur mort n'est pas un accident, et
 * `onClosed` ne doit pas l'afficher comme tel — sans ça la colonne passe par
 * « morte » pendant qu'on la relance, et si l'événement arrive en retard elle y
 * reste.
 */
const rebuilding = new Set<string>();
/**
 * Le processus qui compte, pour chaque fil.
 *
 * Un fil en use plusieurs sans le dire : deux fenêtres qui l'ouvrent en même
 * temps démarrent chacune le sien, et le perdant de la course est tué aussitôt.
 * Or `agent://closed` ne portait que l'identifiant du fil — la mort du perdant se
 * lisait donc comme la mort du fil, une seconde après l'envoi du message. Le
 * bandeau rouge « l'agent s'est arrêté en plein tour » s'affichait par-dessus un
 * agent qui travaillait, et restait là toute la réponse.
 *
 * `start` rend le numéro du processus retenu — le même pour les deux fenêtres,
 * puisque le perdant rend l'information du gagnant. On garde ce numéro, et
 * `onClosed` n'écoute que lui.
 */
const epochs = new Map<string, number>();
/**
 * La reconstruction en cours, pour pouvoir **l'attendre**.
 *
 * Un message envoyé pendant qu'on change le processus part dans celui qui
 * meurt, et le tour ne produit rien — vu pour de vrai en poussant le cran des
 * outils puis en écrivant dans la foulée. On ne le met pas en file : une
 * commande mise en file cesse d'être une commande, et son texte arrive au
 * modèle comme de la prose. On attend le fil neuf, ce qui prend le temps d'un
 * démarrage et ne perd rien.
 */
const rebuilds = new Map<string, Promise<void>>();

/**
 * Les fils dont on a déjà relu la copie sur disque.
 *
 * On relisait « si l'écran est vide ». Mais ton message s'affiche maintenant
 * **avant** que l'agent démarre (voir `prompt`) : l'écran n'est plus vide au
 * moment de relire, et le fil aurait perdu tout ce qui précédait. On retient
 * donc le fait lui-même, et ce qu'on relit se place devant.
 */
const loaded = new Set<string>();
/**
 * Un tour qui se termine sur le message de l'humain sans y répondre.
 *
 * Le diagnostic du moteur le nomme : `result_type=user` — la dernière chose
 * dans la conversation est ce qu'on vient d'écrire. Le message est donc
 * arrivé ; c'est le tour qui manque.
 *
 * **La cause est connue et réparée à la source, ceci est le filet.** Ce
 * diagnostic est celui d'un tour *avorté* : l'adaptateur glissait nos messages
 * à la priorité `now`, qui interrompt le cycle en cours — l'outil qui tournait
 * est tué, le cycle se referme sur ce diagnostic, et le message repart dans un
 * cycle détaché. Mesuré sur le moteur nu : chaque message glissé tuait le
 * travail en cours, souvent le tour entier. On rapièce l'adaptateur pour glisser
 * à `next`, qui attend la fin de l'outil en cours et n'avorte rien — voir
 * `agent_steer` côté Rust et `patches/`. Tout ce qui suit (relance, sourdine)
 * reste en place au cas où un tour mourrait quand même : ça ne coûte rien tant
 * que ça ne sert pas.
 */
const DELIVERED_UNANSWERED = /result_type=user/;
/**
 * Les fils où on a glissé un message sans avoir rien entendu depuis.
 *
 * **Le deuxième message d'affilée est celui qui casse tout.** Glisser dans un
 * tour qui vient de finir referme un tour vide sur lui — l'adaptateur croit
 * encore le tenir, le moteur non — et le tour meurt. Le premier message tue
 * ainsi le tour en cours ; le deuxième, envoyé quelques secondes plus tard,
 * part dans un fil déjà mort parce que la fin du tour ne nous est pas encore
 * parvenue. Deux messages, deux tours vides, et la relance elle-même se fait
 * tuer par le second.
 *
 * Le signe qu'un tour est vivant, c'est qu'il parle : une pensée, un outil, un
 * mot. Tant qu'on n'a rien entendu depuis le message précédent, on ne glisse
 * pas le suivant — il part en file, et la file repart toute seule à la fin du
 * tour, avec son texte. Rien n'est perdu, et dans le cas où le tour était bien
 * mort, ce départ de file **est** la reprise : plus de bandeau rouge du tout.
 *
 * Vidé dès que l'agent redonne signe de vie, et à chaque bord de tour.
 */
const steeredMute = new Set<string>();
/**
 * Combien de relances de suite un fil a déjà consommées, sans qu'un tour
 * aboutisse depuis.
 *
 * La relance est automatique, donc elle doit être **bornée** : si elle retombe
 * sur le même mur, on s'arrête et on laisse la main. Un fil qui se relance en
 * boucle brûlerait des tours en silence, ce qui est pire que le défaut qu'on
 * répare. Remis à zéro dès qu'un tour se termine normalement.
 */
const relaunches = new Map<string, number>();
/**
 * Combien d'essais, et pourquoi pas un seul.
 *
 * Un message glissé en cours de tour peut tomber sur un tour qui vient de
 * finir : l'adaptateur croit encore le tenir, le pousse quand même, et le
 * moteur referme un tour vide dessus — c'est le `result_type=user` du
 * diagnostic. **Chaque message glissé peut produire un de ces tours vides**, et
 * celui qui arrive en retard ne tue pas le tour qui l'a provoqué mais le
 * suivant : notre propre relance. Un seul essai mourait donc systématiquement
 * dès qu'on écrivait deux fois d'affilée, et l'humain se retrouvait devant un
 * bandeau rouge à taper « Continue » à la main.
 *
 * Trois : de quoi absorber deux messages coup sur coup, pas de quoi boucler.
 */
const RELAUNCH_TRIES = 3;
/**
 * L'attente avant de relancer, allongée à chaque essai.
 *
 * Relancer dans la milliseconde, c'est offrir un tour tout neuf au prochain
 * tour vide encore en vol : il le tue au lieu de tomber dans le vide. On laisse
 * la file de l'adaptateur se vider d'abord.
 */
const RELAUNCH_WAIT = 700;
/** Resolved once every listener is registered. See `wire`. */
let ready: Promise<unknown> | null = null;
/** Les tours partis avant qu'on écoute. Voir `catchUpTurns`. */
const catchUp = new CatchUp();

/**
 * The last usage we were told about, kept across a reload.
 *
 * The adapter only announces it **during a turn** — on an assistant message, a
 * result, a compaction. Nothing at rest, and nothing on `session/load`. So a
 * reopened window knew the whole transcript and nothing about how full the
 * context was, until the next message. The gauge simply wasn't there, which
 * reads as broken rather than as unknown.
 *
 * It isn't work state and it doesn't go in the repository (§6): it describes an
 * agent session on this machine, so it sits beside the theme and the panel
 * widths. And it isn't stale in the meantime — no turn has run, so nothing has
 * moved; the next one replaces it either way.
 */
const USAGE = (key: string) => `usage:${key}`;

function rememberedUsage(key: string): Usage {
  try {
    return JSON.parse(localStorage.getItem(USAGE(key)) ?? "{}") as Usage;
  } catch {
    return {};
  }
}

/**
 * Ce qu'on sait d'un fil **sans s'y abonner**.
 *
 * Pour trier une liste, pas pour l'afficher : une ligne qui montre un chiffre
 * passe par `useAgentStream` et se réveille quand il bouge. Ici on veut seulement
 * comparer, une fois, au moment du rendu — et un crochet par élément dans un
 * tri n'existe pas.
 */
export function usageOf(key: string): Usage {
  return stateOf(key).usage;
}

/**
 * L'état d'un fil **sans s'y abonner**, pour qui décide plutôt qu'affiche.
 *
 * Le balayage du compactage automatique lit des dizaines de fils une fois par
 * minute et n'a rien à redessiner : un abonnement par fil le réveillerait à
 * chaque jeton reçu ailleurs. `usageOf` juste au-dessus fait pareil pour les
 * seuls décomptes ; celui-ci rend le tout parce que la décision a besoin du
 * statut, de la file d'attente et des vols en cours.
 */
export function peek(key: string): StreamState {
  return stateOf(key);
}

/**
 * Les fichiers que ce fil a **écrits**, en chemins absolus.
 *
 * Dérivé du déroulé, jamais tenu à part. Les diffs arrivent déjà avec les
 * appels d'outils — l'adaptateur les met dans le contenu de l'appel, pour
 * `Edit` comme pour `Write` (voir `Diff`) — et le transcrit les garde. Un
 * ensemble parallèle vivrait à côté et finirait par le contredire ; surtout, il
 * faudrait le remettre à zéro au bon moment, et le bon moment est exactement ce
 * qu'on n'arrive jamais à tenir deux fois de suite.
 *
 * **La différence avec une photo de l'arbre avant/après.** Celle-ci répond à
 * « qu'est-ce qui a changé », qui n'a plus de sens dès que deux fils écrivent
 * en même temps. Celle-là répond à « qui a écrit », qui reste vrai quel que
 * soit le nombre.
 *
 * **Ce qu'elle ne voit pas**, et c'est la limite à connaître : ce qui change
 * sans passer par un outil d'édition. Un `cargo fmt`, un générateur lancé en
 * commande, un sous-agent qui écrit dans son propre fil — rien de tout ça ne
 * produit de diff ici. Voir `commitTask`, qui décide quoi en faire.
 */
export function written(key: string): string[] {
  const out = new Set<string>(cutWritten.get(key));
  for (const e of stateOf(key).entries) {
    if (e.kind !== "tool") continue;
    for (const d of e.diffs ?? []) if (d.path) out.add(d.path);
  }
  return [...out];
}

function stateOf(key: string): StreamState {
  let s = states.get(key);
  if (!s) {
    // First read of this conversation: give it back what it last knew.
    s = { ...EMPTY, usage: rememberedUsage(key) };
    states.set(key, s);
  }
  return s;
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
 *
 * ---
 *
 * **L'entrée est une mauvaise unité, et le chiffre doit en tenir compte.**
 *
 * Un transcrit plein de ce projet, compté : 250 entrées, dont 212 appels
 * d'outils, 35 messages d'agent et **3 messages humains**. Le plafond est posé
 * dans une unité que l'agent dépense, pas l'humain — quinze `Read` d'affilée
 * consomment cinq fois ce que coûte un échange, et c'est le tour d'hier qui
 * sort par le haut. Sur une conversation bavarde et pauvre en outils, les
 * mêmes 250 tiendraient quatre-vingts messages. La profondeur visible dépend
 * donc de la densité d'outils du travail, ce qui est exactement l'inverse de
 * ce qu'on veut.
 *
 * On garde l'unité — c'est elle qui borne la mémoire, et la remplacer
 * demanderait de peser chaque entrée — mais on monte le chiffre à la mesure du
 * rapport observé : à 15 % d'entrées humaines, mille entrées font une douzaine
 * de tes messages, ce qui est enfin une journée de travail.
 *
 * **Ce qui rend ce chiffre tenable n'existait pas quand 250 a été écrit.** Le
 * coût redouté était le nombre de nœuds ; il a été traité ailleurs depuis. Les
 * appels d'outils sont repliés par groupe (`Stream`, `ToolGroup`) : deux cents
 * d'entre eux occupent une ligne, pas deux cents. `EntryView`, `ToolGroup` et
 * `DiffView` sont mémoïsés, et `dropped` donne à chaque entrée un rang absolu
 * qui ne bouge plus — sans lui, chaque coupe en tête décalait toutes les clés
 * et redessinait le fil entier à chaque jeton. Le seul coût qui monte vraiment
 * avec le plafond est le Markdown des messages d'agent, soit 15 % du tableau.
 *
 * Le second coût est sur disque : le transcrit est réécrit en entier à chaque
 * fin de tour, et il pesait 324 Ko pour ces 250 entrées. Compter donc un peu
 * plus d'un mégaoctet par fil chargé, écrit une fois par tour.
 */
const MAX_ENTRIES = 1000;

/**
 * Les fichiers écrits par des entrées **sorties par le haut**.
 *
 * `written` lit le déroulé, et la coupe à `MAX_ENTRIES` en retire le début :
 * sur un long fil, les premiers fichiers touchés disparaissaient de la liste,
 * et du commit d'une tâche. On garde leurs chemins au moment de la coupe — rien
 * d'autre, les entrées elles-mêmes peuvent partir.
 *
 * En mémoire seulement : après un redémarrage, le fil repart de son transcrit,
 * qui est lui-même coupé. Ce qui est sorti avant reste perdu pour `written`.
 */
const cutWritten = new Map<string, Set<string>>();


function set(key: string, patch: Partial<StreamState>) {
  const next = { ...stateOf(key), ...patch };
  // Une panne ne survit pas au fil qui repart, par quelque chemin que ce soit.
  if (next.status !== "dead") next.failed = false;

  // Done here rather than at every place that writes: there are five, and the
  // one you'd forget would be exactly the one that overflows.
  if (next.entries.length > MAX_ENTRIES) {
    const cut = next.entries.length - MAX_ENTRIES;
    let kept = cutWritten.get(key);
    for (const e of next.entries.slice(0, cut)) {
      if (e.kind !== "tool") continue;
      for (const d of e.diffs ?? []) {
        if (!d.path) continue;
        if (!kept) cutWritten.set(key, (kept = new Set()));
        kept.add(d.path);
      }
    }
    next.entries = next.entries.slice(cut);
    // `turnStart` is an index into this array: without this shift it would
    // point at the wrong message and the current turn would display crooked.
    next.turnStart = Math.max(0, next.turnStart - cut);
    // Même raison, pour l'affichage : ce qui sort par le haut doit rester
    // compté, sinon la première entrée visible reprend le rang de celle qu'elle
    // remplace et le fil se remonte entier à chaque jeton.
    next.dropped += cut;
    next.trimmed = true;
  }

  states.set(key, next);
  listenersOf(key).forEach((l) => l());
}

/**
 * Writes the transcript to disk — one write at a time, per thread.
 *
 * `transcript_write` carries the **whole** transcript, and the command runs
 * off the main thread now: two writes fired back to back could finish in
 * either order, and the older would win. Chaining them keeps the order
 * they were asked in. The chain is per key, so one slow thread doesn't hold
 * the others; and a failure is dropped where it is — the next write still
 * runs, with the full list, so the file catches up.
 */
const writing = new Map<string, Promise<void>>();
function persist(key: string, entries: Entry[]) {
  const projectId = projects.get(key);
  if (!projectId) return Promise.resolve();
  const next = (writing.get(key) ?? Promise.resolve())
    .then(() => invoke("transcript_write", { projectId, conversation: key, entries }))
    .catch(() => {})
    .then(() => {
      if (writing.get(key) === next) writing.delete(key);
    });
  writing.set(key, next);
  return next;
}

/**
 * One seam per compaction, not one per announcement.
 *
 * The end **flips the line that was already there** rather than adding a
 * second: “compacting…” then “compacted” underneath would read as two events
 * where there was one. Searched backwards for the running one — a tool call can
 * land in between, and the last entry is then not ours.
 *
 * With none found we draw the outcome alone. That happens on a session we
 * reopened mid-compaction: we get the end without the beginning, and saying so
 * beats saying nothing.
 */
function markCompaction(
  key: string,
  c: { state: "running" | "done" | "failed"; reason?: string }
) {
  const entries = stateOf(key).entries;
  const running = entries.some((e) => e.kind === "compact" && e.state === "running");

  // One row already open: the banner is telling us what we already drew. An
  // adapter that emits it for a manual `/compact` too — versions differ on
  // this — must not give us two rows for one compaction.
  if (c.state === "running" && running) return;

  if (c.state !== "running") {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind === "compact" && e.state === "running") {
        const next = entries.slice();
        next[i] = { ...e, ...c };
        set(key, { entries: next });
        return;
      }
    }
  }
  set(key, { entries: [...entries, { kind: "compact", ...c }] });
}

/**
 * Quelle conversation suit laquelle.
 *
 * Le lien vit dans le fichier — un fork porte le nom de son parent — mais il
 * faut aussi le savoir **dans le sens de la lecture** : quand un tour se
 * termine, la question est « à qui dois-je le dire ». D'où cette table, remplie
 * à l'ouverture du fork et rétablie au chargement de la liste.
 */
const forkOf = new Map<string, string>();

/**
 * Une conversation vient d'être ouverte à côté de `parent`.
 *
 * La ligne est posée **ici** et pas dans l'interface : c'est une entrée du fil,
 * au même titre qu'un message, et elle doit survivre au démontage de la colonne
 * comme le reste.
 */
export function spawnFork(parent: string, fork: string, title: string) {
  forkOf.set(fork, parent);
  push(parent, { kind: "fork", id: fork, title, state: "running" });
}

/** Le lien retrouvé au chargement, sans rien changer à ce qui est affiché. */
export function linkFork(parent: string, fork: string) {
  forkOf.set(fork, parent);
}

/**
 * Le fork est ouvert : on le démarre, puis on lui remet son brief.
 *
 * **`start` avant `prompt`, et c'était tout le défaut.** `prompt` cherche le
 * projet de la conversation dans une table que seul `start` remplit ; sur une
 * colonne qui vient de naître elle est vide, donc il levait « conversation
 * without a project » avant d'avoir rien tenté. L'appel venait de l'écouteur de
 * `forks://spawned`, qui avalait l'erreur : l'onglet s'ouvrait, restait vide à
 * jamais, et son repère dans le fil parent annonçait « travaille » sans que
 * rien ne travaille. C'est ce qu'on voit quand on livre une fonctionnalité sans
 * l'avoir jamais exercée de bout en bout.
 *
 * `prompt` sait pourtant démarrer une session — mais seulement une fois qu'il a
 * trouvé le projet, c'est-à-dire jamais dans ce cas-là. On le lui donne.
 */
export async function briefFork(
  parent: string,
  fork: string,
  projectId: string,
  prompt: string,
  brief: string
) {
  try {
    const s = streamOf(fork);
    await s.start(projectId);
    await s.prompt(prompt, { echoText: brief });
  } catch (e) {
    // Un fork qui n'a pas reçu son brief ne travaille pas. Le dire vaut mieux
    // que de laisser tourner un repère qui ment — l'humain n'a aucun autre
    // moyen d'apprendre que le fil qu'il a vu naître est mort-né.
    markFork(parent, fork, { state: "failed", reason: errorText(e) });
  }
}

/**
 * Une commande longue vient d'être lancée depuis ce fil.
 *
 * L'événement porte déjà la conversation — c'est Rust qui l'a retenue au moment
 * de l'appel d'outil — donc on n'a rien à deviner ici.
 */
export function startRun(key: string, id: string, name: string) {
  push(key, { kind: "run", id, name, state: "running" });
}

/**
 * Elle est finie, et son code dit laquelle des deux fins.
 *
 * `0` est un succès, tout le reste un échec, `null` un arrêt à la main : c'est
 * la même règle que pour une tâche déclarée, et il n'y a pas de raison qu'une
 * commande ad hoc soit jugée autrement.
 */
export function endRun(key: string, id: string, code: number | null) {
  patchRun(key, id, {
    state: code === 0 ? "done" : "failed",
    ...(code === null ? {} : { code }),
  });
}

/** On est allé lire sa sortie : elle quitte le bandeau. */
export function markRunSeen(key: string, id: string) {
  patchRun(key, id, { seen: true });
}

/**
 * Toutes les commandes finies, vues d'un coup.
 *
 * **Une seule écriture, pas une par ligne.** `markRunSeen` recopie le transcrit
 * entier à chaque appel ; le faire en boucle sur cinq commandes, c'est cinq
 * recopies et cinq redessins du fil pour un seul geste de l'humain.
 *
 * Celles qui tournent ne sont pas concernées : les écarter reviendrait à les
 * perdre de vue sans les arrêter, ce qui est exactement le contraire du service
 * rendu — même règle qu'à la croix d'une ligne.
 */
export function markRunsSeen(key: string) {
  const entries = stateOf(key).entries;
  let touched = false;
  const next = entries.map((e) => {
    if (e.kind !== "run" || e.state === "running" || e.seen) return e;
    touched = true;
    return { ...e, seen: true };
  });
  if (touched) set(key, { entries: next });
}

function patchRun(
  key: string,
  id: string,
  c: { state?: "running" | "done" | "failed"; code?: number; seen?: boolean }
) {
  const entries = stateOf(key).entries;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "run" && e.id === id) {
      const next = entries.slice();
      next[i] = { ...e, ...c };
      set(key, { entries: next });
      return;
    }
  }
}

/** Met à jour la ligne que `parent` garde sur `fork`. */
function markFork(
  parent: string,
  fork: string,
  c: { state: "running" | "done" | "failed"; reason?: string }
) {
  const entries = stateOf(parent).entries;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "fork" && e.id === fork) {
      const next = entries.slice();
      next[i] = { ...e, ...c };
      set(parent, { entries: next });
      return;
    }
  }
}

/**
 * La dernière chose que tu as demandée, dans ce qui est déjà à l'écran.
 *
 * Un recadrage (`steering`) n'ouvre pas un tour : le renvoyer enverrait la
 * correction sans ce qu'elle corrigeait. Même règle que le découpage en tours
 * dans `Stream`, pour la même raison.
 */
function lastAsk(entries: Entry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "user" && !e.steering) return e.text;
  }
  return "";
}

/** The one command whose turn we render ourselves. */
export const COMPACT = "/compact";

/**
 * Le tour a fini sans qu'aucun compactage n'ait eu lieu.
 *
 * Écrit ici plutôt que traduit : c'est une **anomalie**, pas un état prévu du
 * produit. Elle veut dire que la commande n'est pas arrivée là où on croyait —
 * et la seule fois où elle s'est produite, c'est parce que le message partait
 * précédé d'un séparateur, ce qui suffisait à ce que la commande ne soit plus
 * en tête (`agentIpc.rs`, `agent_prompt`).
 */
const NOTHING_COMPACTED = "rien n'a été compacté — la commande n'a pas été reconnue";

/** Un fork qu'on retrouve « en cours » au chargement : il ne l'est plus. */
const STOPPED_ON_CLOSE = "interrompue à la fermeture — ouvre-la pour voir où elle en est";

/** The running row takes the text the agent hands back, chunk by chunk. */
function appendSummary(key: string, text: string) {
  const entries = stateOf(key).entries;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "compact" && e.state === "running") {
      const next = entries.slice();
      next[i] = { ...e, summary: (e.summary ?? "") + text };
      set(key, { entries: next });
      return;
    }
  }
}

/**
 * Un message d'humain : posé ici, **et** porté aux autres vues du même fil.
 *
 * Un seul passage pour les trois façons de parler — écrire, réorienter,
 * répondre à une question — parce qu'une quatrième ajoutée un jour n'en ferait
 * que la moitié, et que la moitié manquante est invisible depuis la fenêtre où
 * l'on tape. Voir `agentIpc.said` pour ce que la seconde vue affichait sans ça.
 */
function said(key: string, s: Said) {
  push(key, { kind: "user", ...s });
  void agentIpc.said(key, s).catch(() => {});
}

/**
 * Les erreurs rouges du fil que l'agent n'a pas encore lues.
 *
 * Elles s'affichent pour l'humain, et l'agent n'en savait rien : il fallait
 * lui en faire une capture. Elles partent avec le prochain message — jamais
 * seules : une erreur ne doit pas lancer un tour que personne n'a demandé.
 */
const unseen = new Map<string, string[]>();
const UNSEEN_MAX = 5;

/** Le message tel que l'agent le reçoit : les erreurs d'abord, s'il y en a. */
export function withUnseen(errors: readonly string[], text: string): string {
  if (!errors.length) return text;
  return [
    "[Ce que l'écran a affiché en erreur depuis ton dernier tour — l'humain l'a vu, toi non :]",
    ...errors.map((e) => `- ${e.trim().replace(/\n/g, "\n  ")}`),
    "",
    text,
  ].join("\n");
}

/**
 * Un fil déclaré mort qui parle encore n'est pas mort.
 *
 * Le filet sous `onClosed` : si une fin de processus a encore été lue à tort,
 * la première ligne de l'agent la dément. On retire le bandeau « arrêté en
 * plein tour » s'il est le dernier avertissement du fil, et on rouvre le tour
 * — sa vraie fin le refermera, `onTurnEnd` ne descend jamais sous zéro.
 */
const TURN_EVENTS = new Set<AgentEvent["kind"]>(["text", "thought", "tool", "plan"]);

function revive(key: string) {
  const st = stateOf(key);
  if (st.status !== "dead") return;
  const died = translate("conversation.died");
  let at = st.entries.length - 1;
  while (at >= 0 && st.entries[at].kind !== "error") at--;
  const entries =
    at >= 0 && (st.entries[at] as { text?: string }).text === died
      ? [...st.entries.slice(0, at), ...st.entries.slice(at + 1)]
      : st.entries;
  set(key, {
    status: "busy",
    error: null,
    failed: false,
    inFlight: Math.max(1, st.inFlight),
    busySince: st.busySince || Date.now(),
    entries,
  });
}

/** Merges successive chunks of the same kind. */
function push(key: string, e: Entry) {
  if (e.kind === "error") {
    unseen.set(key, [...(unseen.get(key) ?? []), e.text].slice(-UNSEEN_MAX));
  }
  const state = stateOf(key);
  const last = state.entries[state.entries.length - 1];
  // Codex peut alterner les fragments de deux réponses. On rassemble ceux
  // du même tour sans traverser un message humain ou un appel d'outil.
  if (e.kind === "agent" && e.turnId) {
    for (let i = state.entries.length - 1; i >= state.turnStart; i--) {
      const row = state.entries[i];
      if (row.kind !== "agent") break;
      if (row.turnId !== e.turnId) continue;
      const entries = state.entries.slice();
      entries.splice(i, 1);
      entries.push({ ...row, text: row.text + e.text });
      set(key, { entries });
      return;
    }
    set(key, { entries: [...state.entries, e] });
    return;
  }
  if (
    last &&
    (e.kind === "agent" || e.kind === "thought") &&
    state.entries.length > state.turnStart &&
    last.kind === e.kind
  ) {
    const merged = { ...last, text: last.text + e.text } as Entry;
    set(key, { entries: [...state.entries.slice(0, -1), merged] });
    return;
  }
  set(key, { entries: [...state.entries, e] });
}

/**
 * Rouvre la session d'une conversation, sans rien lui faire oublier.
 *
 * Le processus n'est qu'un cache : on le tue, `session/load` le fait renaître
 * avec toute sa mémoire. Ce qu'il retrouve en revanche, c'est une liste
 * d'outils fraîche — c'est tout l'objet de la manœuvre.
 *
 * Ça se paie : le tour suivant repart sur un cache d'entrée froid, puisque le
 * moteur est neuf. Pour un cran de réglage poussé à la main, c'est le bon prix.
 */
function rebuild(key: string, projectId: string): Promise<void> {
  const running = rebuilds.get(key);
  if (running) return running;
  // Un tour est parti entre le moment où on a décidé et celui-ci : on ne le
  // coupe pas. Il sera reconstruit à sa fin, comme les autres.
  if (stateOf(key).inFlight > 0) {
    restale.add(key);
    return Promise.resolve();
  }

  const done = (async () => {
    rebuilding.add(key);
    try {
      await agentIpc.stop(projectId, key);
      // `start` refuse de rien faire tant qu'on se dit prêt : on est mort, on
      // le dit.
      set(key, { status: "idle", inFlight: 0, busySince: 0 });
      await streamOf(key).start(projectId);
    } catch {
      // Un agent qui ne revient pas se voit : la colonne le dit toute seule.
    } finally {
      rebuilding.delete(key);
      rebuilds.delete(key);
    }
    // Ce qui attendait part maintenant, dans le processus neuf — jamais dans
    // celui qu'on vient de tuer.
    await streamOf(key).flush();
  })();

  rebuilds.set(key, done);
  return done;
}

/**
 * Les outils du projet ont changé — on redonne à ses agents la liste qu'ils
 * devraient avoir.
 *
 * Chaque fenêtre ne connaît que les conversations qu'elle a démarrées, donc
 * chacune s'occupe des siennes. Deux fenêtres sur **la même** conversation la
 * reconstruiraient à deux ; `boot` sait déjà départager deux démarrages
 * concurrents, et le cas demande d'avoir poussé le cran pendant que la même
 * conversation est ouverte deux fois.
 */
export function retool(projectId: string) {
  for (const [key, id] of projects) {
    if (id !== projectId) continue;
    const st = stateOf(key);
    // Rien qui tourne : le prochain démarrage prendra la bonne liste de
    // lui-même.
    if (st.status === "idle" || st.status === "dead") continue;
    if (st.inFlight > 0) {
      restale.add(key);
      continue;
    }
    void rebuild(key, projectId);
  }
}

/**
 * Wiring the listeners — and **saying when they're actually up**.
 *
 * Tauri registers a listener through an IPC round trip: `listen()` hands back a
 * promise, and until it resolves the webview is deaf. Everything emitted in
 * between is not queued, it is **lost** — `emit` writes to whoever is listening
 * at that instant and to nobody else.
 *
 * For a stream of chunks that costs nothing: the first two tokens go missing
 * and the next thousand arrive. But `available_commands_update` is announced
 * **once**, right after `session/new` — miss it and the conversation believes
 * for its whole life that the agent can do nothing. That's how you got a list
 * holding only our own two commands, and `/compact` refused in a window where
 * it worked.
 *
 * It stayed hidden because it's a race, and the packaged build won it: a
 * development webview loads its module graph unbundled, so the round trip lands
 * later against a Rust side that is doing the same work at the same speed.
 * “It works in the installed version” was the symptom of an order nobody had
 * pinned down.
 *
 * So `wire` returns a promise, and starting an agent waits for it. Rendering
 * doesn't — a listener attached one tick late costs a subscriber nothing.
 */
function wire(): Promise<unknown> {
  if (ready) return ready;

  const pending: Promise<unknown>[] = [];
  /** Keeps the promise **and** hands it to `subscribe`, which swallows it. */
  const on = <T>(p: Promise<T>): void => {
    pending.push(p);
    subscribe(p as Promise<() => void>);
  };

  on(
    agentIpc.onEvent((key, ev) => {
      // L'agent parle : le tour est vivant, le message suivant peut y entrer.
      steeredMute.delete(key);
      // Seulement ce qui est un tour en train de se faire : une annonce de
      // commandes ou de réglages arrive aussi d'un agent qui n'a pas démarré.
      if (TURN_EVENTS.has(ev.kind)) revive(key);

      switch (ev.kind) {
        case "text": {
          // The marking happens here, at the source: the turn knows what it is,
          // and the rendering has nothing left to infer from the text.
          const cmd = ev.spontaneous ? null : stateOf(key).commandTurn;

          // A `/compact` we asked for: what arrives between the two banners is
          // the summary it just wrote. Its text joins the row we already drew
          // rather than becoming a second thing about the same event.
          if (cmd === COMPACT) {
            appendSummary(key, ev.text);
            break;
          }

          push(key, {
            kind: "agent",
            text: ev.text,
            ...(ev.turnId ? { turnId: ev.turnId } : {}),
            ...(cmd ? { command: cmd } : {}),
          });
          break;
        }
        case "thought":
          push(key, { kind: "thought", text: ev.text });
          break;
        // Un compactage n'est pas une parole : la brique le reconnaît chez
        // chaque fournisseur et nous le donne à part. Même rendu, qu'il vienne
        // de l'agent seul ou d'un `/compact` demandé.
        case "compaction":
          markCompaction(key, {
            state: ev.state,
            ...(ev.reason ? { reason: ev.reason } : {}),
          });
          break;
        case "tool": {
          const status = ev.status ?? "";
          watchGit(key, ev.id, Boolean(ev.shell), status);
          const known = stateOf(key).entries.some(
            (e) => e.kind === "tool" && e.id === ev.id
          );
          if (!known) {
            // Un outil de service de l'atelier devient une ligne de service.
            const serviceId = isServiceCall(ev) ? ev.brief : undefined;
            if (serviceId) {
              push(key, { kind: "service", serviceId });
              break;
            }
            set(key, {
              entries: [
                ...stateOf(key).entries,
                {
                  kind: "tool",
                  id: ev.id,
                  title: ev.title ?? "outil",
                  status: status || "pending",
                  brief: ev.brief ?? "",
                  said: ev.said,
                  input: ev.input ?? "",
                  agent: ev.agent,
                  diffs: diffsOf(ev.diffs),
                  ...(ev.mcp ? { mcp: ev.mcp } : {}),
                },
              ],
            });
            break;
          }
          set(key, {
            entries: stateOf(key).entries.map((e) =>
              e.kind === "tool" && e.id === ev.id
                ? {
                    ...e,
                    status: status || e.status,
                    // **The refined title.** A call is announced before its
                    // input has finished streaming, then sent again whole —
                    // that second one is where “Read File” becomes
                    // “Read src/x.tsx”.
                    title: ev.title ?? e.title,
                    brief: ev.brief || e.brief,
                    said: ev.said || e.said,
                    input: ev.input || e.input,
                    agent: ev.agent || e.agent,
                    // The diff arrives with the update, not with the call: only
                    // once the write is done do we know the before.
                    diffs: ev.diffs?.length ? diffsOf(ev.diffs) : e.diffs,
                    ...(ev.mcp ? { mcp: ev.mcp } : {}),
                  }
                : e
            ),
          });
          break;
        }
        case "plan":
          set(key, { plan: ev.entries.filter((e) => e.text) });
          break;
        case "config":
          set(key, { config: readConfig(ev.options) });
          break;
        case "commands":
          set(key, { commands: ev.commands.filter((c) => c?.name) });
          break;
        case "usage": {
          // Only what this event carries. The running totals are ours and are
          // kept — an update that reset them would empty the panel every few
          // seconds.
          const usage: Usage = {
            ...stateOf(key).usage,
            used: ev.used,
            size: ev.size,
            cost: ev.cost ?? stateOf(key).usage.cost,
            at: Date.now(),
          };
          set(key, { usage });
          localStorage.setItem(USAGE(key), JSON.stringify(usage));
          break;
        }
      }
    })
  );

  // Un autre fournisseur, une autre session : ses réglages remplacent tout.
  on(
    agentIpc.onSwitched((key, info) =>
      set(key, { config: readConfig(info.config), canSteer: Boolean(info.steer) })
    )
  );

  subscribe(
    agentIpc.onTurnEnd((key, t) => {
      catchUp.heard(key);
      steeredMute.delete(key);
      const before = stateOf(key);
      const inFlight = Math.max(0, before.inFlight - 1);
      // What this turn actually cost, added to what the conversation had. The
      // agent hands us the turn's tally and forgets it; the running total is
      // ours to keep.
      /** On rouvre un tour nous-mêmes : décidé plus bas, agi tout à la fin. */
      let relaunching = false;
      /** Combien de relances ce fil avait déjà consommées avant celle-ci. */
      let tries = 0;
      const u = t.usage;
      /**
       * Un `/compact` qui finit lève le drapeau, un tour normal l'éteint — voir
       * `Usage.compacted`. Même un `/compact` refusé le lève : il n'y avait déjà
       * rien à couper, et rien n'a été ajouté depuis.
       */
      const compacted = !t.spontaneous && before.commandTurn === COMPACT;
      // The stamp goes on even when the turn carried no tally: a turn that ends
      // is a call that was made, so the cache was refreshed whether or not
      // anyone told us what it cost. Dating only the turns that report would
      // leave a thread looking colder than it is, and the whole point of the
      // stamp is to be trusted when it says “this one has gone cold”.
      const usage: Usage = u
        ? {
            ...before.usage,
            input: (before.usage.input ?? 0) + u.input,
            output: (before.usage.output ?? 0) + u.output,
            cacheRead: (before.usage.cacheRead ?? 0) + u.cacheRead,
            cacheWrite: (before.usage.cacheWrite ?? 0) + u.cacheWrite,
            turns: (before.usage.turns ?? 0) + 1,
            at: Date.now(),
            compacted,
          }
        : { ...before.usage, at: Date.now(), compacted };
      localStorage.setItem(USAGE(key), JSON.stringify(usage));

      set(key, {
        inFlight,
        busySince: inFlight === 0 ? 0 : before.busySince,
        status: inFlight === 0 ? "ready" : "busy",
        usage,
        lastTurnText: t.text ?? "",
        turnSeq: before.turnSeq + 1,
        // The turn is over: what comes next is no longer the command's result.
        commandTurn: t.spontaneous && inFlight ? before.commandTurn : null,
      });
      // Une compaction qu'on a demandée n'a pas non plus de bandeau « terminé » :
      // la fin du tour **est** sa fin. On lit `before`, le `set` ci-dessus ayant
      // déjà effacé `commandTurn`.
      //
      // **Mais un tour qui finit ne prouve rien.** Un tour finit toujours, et on
      // annonçait « terminé » à chaque fois, y compris quand rien n'avait été
      // compacté.
      //
      // Ce qui tranche, c'est la ligne elle-même. On en a ouvert une « en
      // cours » en envoyant la commande, avant d'avoir la moindre nouvelle :
      // c'est une promesse, pas un constat. Seul un bandeau de l'adaptateur la
      // referme. Donc **une ligne encore ouverte à la fin du tour est une
      // promesse non tenue** — personne n'a compacté.
      //
      // Chercher l'inverse était l'erreur : on prenait « une ligne en cours
      // existe » pour la preuve du compactage, alors que réussir est justement
      // ce qui l'éteint. Un vrai compactage se voyait donc refuser après coup,
      // sous sa propre ligne « TERMINÉ ».
      if (compacted) {
        const last = before.entries.filter((e) => e.kind === "compact").pop();
        if (!t.ok) {
          markCompaction(key, { state: "failed", reason: errorText(t.error) });
        } else if (last?.state === "running") {
          markCompaction(key, { state: "failed", reason: NOTHING_COMPACTED });
        }
        // Sinon le bandeau a déjà dit ce qu'il en était : on ne le double pas.
      } else if (!t.ok) {
        // Rien n'a été écrit pendant ce tour : on peut proposer de le refaire
        // sans risquer de faire deux fois ce qui a déjà été fait.
        const raw = errorText(t.error);
        const empty = !(t.text ?? "").trim();
        /** Le tour a échoué mais le message, lui, est bien parvenu. */
        // **Sauf quand le message est arrivé.** Alors renvoyer le dirait deux
        // fois, et c'est le tour qu'il faut refaire, pas le message.
        //
        // **Et on ne demande plus que le tour soit vide.** Un message glissé en
        // cours de tour tue le tour où il tombe : l'agent avait déjà écrit trois
        // paragraphes, le diagnostic dit quand même `result_type=user`, et rien
        // ne reprenait — l'humain lisait une demi-réponse suivie d'une alerte
        // rouge, avec sa question restée sans réponse dans la mémoire de
        // l'agent. Ce que le diagnostic nomme est indépendant de ce que le tour
        // a produit : la dernière chose dans le fil est ce qu'on a écrit. La
        // relance n'ajoute aucun texte, donc elle ne refait rien deux fois —
        // elle rouvre un tour, ce qui est exactement ce qui manque.
        const delivered = DELIVERED_UNANSWERED.test(raw);
        // **Un tour va rouvrir tout seul.** Un autre est encore en vol, ou la
        // file part maintenant, ou le fil se reconstruit et repartira avec ce
        // qui attend : dans les trois cas le message sera repris sans que
        // personne ait à lever le petit doigt.
        //
        // On regarde **avant** le vidage de la file et avant `restale.delete`,
        // plus bas : les deux effacent ce qu'on cherche à voir, et lus après
        // ils répondaient toujours « rien n'attend ».
        const covered =
          inFlight > 0 || stateOf(key).queued.length > 0 || restale.has(key);
        tries = relaunches.get(key) ?? 0;
        relaunching = delivered && !covered && tries < RELAUNCH_TRIES;
        const asked = !t.spontaneous && empty && !delivered ? lastAsk(before.entries) : "";
        // **Une panne qu'on répare n'est pas une panne.** Le tour manquant se
        // rouvre dans la seconde, sans rien demander et sans rien perdre :
        // l'annoncer ne laisserait à l'humain qu'une alerte rouge sous une
        // conversation qui repart toute seule. On ne se tait que tant que ça
        // marche — au deuxième tour vide d'affilée, la relance a déjà été
        // tentée, et là il faut bien le dire.
        if (!delivered || !(relaunching || covered)) {
          push(key, {
            kind: "error",
            text: raw,
            ...(asked ? { resend: asked } : {}),
            ...(delivered ? { delivered: true } : {}),
          });
        }
      } else {
        // Un tour qui aboutit remet le compteur à zéro : la relance suivante,
        // s'il y en a une, aura de nouveau droit à ses essais.
        relaunches.delete(key);
      }

      // Un fork qui se tait, c'est un fork qui a fini.
      //
      // **On ne lui demande pas son avis.** Il n'a aucun moyen de déclarer sa
      // victoire qu'on aurait raison de croire — il croit toujours avoir fini —
      // alors que la fin d'un tour est un fait. Et tant qu'il en reste un en
      // vol, on ne dit rien : il enchaîne peut-être sur ce qu'on vient de lui
      // écrire.
      const parent = forkOf.get(key);
      if (parent && inFlight === 0) {
        markFork(
          parent,
          key,
          t.ok ? { state: "done" } : { state: "failed", reason: errorText(t.error) }
        );
      }

      // **C'est à l'humain**, sauf si quelqu'un d'autre reprend la main. Lu
      // avant le vidage de la file et avant `restale.delete`, pour la même
      // raison que `covered` plus haut : les deux effacent ce qu'on regarde.
      if (
        inFlight === 0 &&
        !relaunching &&
        !before.ask && !before.permission && !before.elicitation &&
        !parent &&
        stateOf(key).queued.length === 0 &&
        !restale.has(key)
      ) {
        set(key, { handed: stateOf(key).handed + 1 });
      }

      // The queue goes now, and only now. After an interruption too: that's
      // precisely what you expect from a stop — that it moves on, not that it
      // loses what you wrote.
      //
      // **Sauf s'il faut d'abord le reconstruire** : ce qui est en file part
      // alors dans le nouveau processus, pas dans celui qu'on est en train de
      // tuer.
      if (inFlight === 0) {
        const pid = projects.get(key);
        // `rebuild` vide la file lui-même, une fois le fil neuf debout.
        if (pid && restale.delete(key)) void rebuild(key, pid);
        else void streamOf(key).flush();
      }

      // **On relance le tour manquant, plutôt que d'attendre un « t'es là ? ».**
      //
      // Le message est dans la mémoire de l'agent, il n'y a rien à renvoyer :
      // ce qui manque est un tour pour le reprendre. On en ouvre un sans rien
      // ajouter — pas d'écho, donc aucune phrase sous l'avatar de personne — et
      // le préambule de situation suffit à le mettre en route.
      //
      // Jamais par-dessus une file : ce qui attend fera le même travail et
      // portera en plus ce que l'humain a écrit entre-temps. La décision a été
      // prise plus haut, quand la file et la reconstruction étaient encore
      // lisibles ; il ne reste ici qu'à l'appliquer.
      //
      // **Mais pas tout de suite.** Un deuxième tour vide peut encore être en
      // vol — un message glissé en produit un chacun — et relancer dans la
      // milliseconde lui offre notre tour tout neuf à tuer. On attend qu'ils
      // retombent dans le vide, un peu plus longtemps à chaque essai.
      if (relaunching) {
        relaunches.set(key, tries + 1);
        window.setTimeout(() => {
          // Relu au moment de tirer, pas au moment de décider : l'humain a pu
          // écrire pendant l'attente, et son message fait le travail à notre
          // place — avec son texte en plus.
          const now = stateOf(key);
          if (now.inFlight > 0 || now.queued.length > 0 || restale.has(key)) {
            return;
          }
          void streamOf(key).prompt("", { echo: false }).catch(() => {});
        }, RELAUNCH_WAIT * (tries + 1));
      }

      // A turn is what spends the plan, so it is the moment the figure in the
      // side panel stops being true. Announced unconditionally: `planSpent`
      // holds its own beat, and a turn that ended while another still runs has
      // spent all the same.
      planSpent();

      // We save at the end of a turn, not on every chunk: one write per turn is
      // enough, and the stream stays fluid.
      void persist(key, stateOf(key).entries);

      // Le fil d'un agent autonome qu'on n'a pas ouvert ici : le service vient
      // de l'écrire. En garder une copie la montrerait en double à l'ouverture,
      // devant celle du disque.
      if (inFlight === 0 && isCrew(key) && !projects.has(key)) {
        set(key, { entries: [], turnStart: 0, dropped: 0, trimmed: false });
      }
    })
  );

  // Une autre vue du même fil vient de parler. On ne filtre pas sur les fils
  // qu'on affiche : un état existe ici pour chaque fil qu'on a touché, et celui
  // qu'on n'a jamais ouvert n'a pas d'entrées à décaler.
  on(agentIpc.onSaid((key, s) => push(key, { kind: "user", ...s })));

  // Un modèle choisi depuis le téléphone : le sélecteur d'ici doit le montrer.
  on(agentIpc.onConfig((key, raw) => set(key, { config: readConfig(raw) })));
  on(agentIpc.onPermission((key, p) => set(key, { permission: p })));
  on(
    agentIpc.onPermissionDone((key, id) => {
      if (stateOf(key).permission?.requestId === id) set(key, { permission: null });
    })
  );
  on(agentIpc.onElicitation((key, e) => set(key, { elicitation: e })));
  on(
    agentIpc.onElicitationDone((key, id) => {
      if (stateOf(key).elicitation?.requestId === id) set(key, { elicitation: null });
    })
  );
  on(agentIpc.onRedirect((key, r) => set(key, { redirect: r })));
  on(agentIpc.onAutoConfirmed((key, text) => push(key, { kind: "confirmed", text })));
  on(agentIpc.onAsk((key, a) => set(key, { ask: a })));
  on(
    agentIpc.onAskDone((key, id) => {
      if (stateOf(key).ask?.askId === id) set(key, { ask: null });
    })
  );

  on(
    agentIpc.onTurnStart((key, spontaneous) => {
      catchUp.heard(key);
      // Un tour neuf est vivant par définition : ce qu'on y glissera aura sa
      // chance, quel que soit le silence du tour d'avant.
      steeredMute.delete(key);
      // Our own send comes back to us too: `prompt()` already counted it.
      const mine = localStarts.get(key) ?? 0;
      if (!spontaneous && mine > 0) {
        localStarts.set(key, mine - 1);
        return;
      }
      // A turn launched by **another** window — the preview drives `main`
      // while the workshop shows it. Counted here, this window says "busy"
      // like the other one, instead of "ready" for the whole turn; and its
      // own queue waits for the end instead of cutting into the middle.
      const st = stateOf(key);
      set(key, {
        ...(spontaneous && !st.inFlight ? { turnStart: st.entries.length } : {}),
        inFlight: st.inFlight + 1,
        busySince: st.busySince || Date.now(),
        status: "busy",
      });
    })
  );

  on(
    agentIpc.onClosed((key, epoch, current) => {
      // **Un processus qu'on a déjà remplacé n'a plus le droit de parler pour
      // le fil.** Deux fenêtres qui ouvrent la même conversation démarrent
      // chacune un agent ; le second à finir se voit tué sur place, et sa
      // sortie se referme pendant que le premier répond. Sans ce filtre, sa
      // fin de tuyau tuait un fil vivant — voir `epochs`.
      //
      // Rust a le dernier mot quand il le donne : un agent recyclé que le
      // message suivant a rallumé là-bas porte un numéro que cette fenêtre n'a
      // jamais appris, et c'est la fin — lente, sur une machine chargée — de
      // l'ancien qui arrivait ici sous le numéro connu.
      if (current === false) return;
      const mine = epochs.get(key);
      if (current === undefined && mine !== undefined && epoch !== 0 && epoch !== mine)
        return;
      const before = stateOf(key);
      // Une mort qu'on a demandée n'est pas une panne : `rebuild` tient l'état
      // de bout en bout, et laisser passer ça ici afficherait « morte » au
      // milieu d'une relance.
      //
      // **Sauf si elle a emporté un tour.** On ne coupe jamais exprès un fil
      // qui travaille, mais si ça arrivait quand même, se taire laisserait
      // `inFlight` en l'air : tout ce qui suit ferait la queue derrière un tour
      // qui ne finira pas. Une mort silencieuse ne vaut que pour un fil au
      // repos.
      if (rebuilding.has(key) && before.inFlight === 0) return;
      localStarts.delete(key);
      // The process died: no turn-end will ever come. `status: "dead"` alone
      // left `inFlight` up — every next message queued behind a turn that
      // would never finish, `waitTurn()` hung, and a task stayed "running"
      // with no way out. Everything that was waiting on the process dies
      // with it: the counters, the pending permission, the open question.
      set(key, {
        status: "dead",
        // Au repos, une fin de processus est un arrêt ; en plein tour, une panne.
        failed: before.inFlight > 0,
        inFlight: 0,
        busySince: 0,
        permission: null,
        elicitation: null,
        // **Sauf la question d'un fil au repos** : son tour est fini, elle
        // attend l'humain sans limite (`wait_human`), et le recyclage d'un
        // agent inactif ne doit pas l'effacer. Répondue, elle part en message
        // et relance l'agent.
        ask: before.inFlight > 0 ? null : before.ask,
        commandTurn: null,
        // Only when something was actually in flight: the bump is what
        // releases `waitTurn()`, and an idle death has nobody to release.
        ...(before.inFlight > 0
          ? { turnSeq: before.turnSeq + 1, lastTurnText: "" }
          : {}),
      });
      if (before.inFlight > 0) {
        push(key, { kind: "error", text: translate("conversation.died") });
      }
    })
  );

  on(listen<string>("settings://tools", (e) => retool(e.payload)));

  // `all`, not `race`: one listener up out of five is still four deaf ones.
  // Puis seulement, une fois qu'on entend tout, ce qu'on a manqué avant.
  ready = Promise.all(pending).then(catchUpTurns);
  return ready;
}

/**
 * Les tours déjà en cours quand cette fenêtre s'est mise à écouter.
 *
 * Leur départ a été annoncé avant nous : sans ce rattrapage, un fil qui
 * travaille se lisait « terminé » dès son premier morceau reçu, dans la grille
 * comme dans l'onglet. Voir `CatchUp` pour ce qui arrive pendant la question.
 */
async function catchUpTurns() {
  catchUp.begin();
  const turning = await invoke<Record<string, number>>("agent_turning").catch(
    () => ({}) as Record<string, number>
  );
  for (const [key, n] of catchUp.settle(turning, (k) => stateOf(k).inFlight)) {
    const st = stateOf(key);
    // Un fil déclaré mort se rouvre à sa première ligne (`revive`).
    if (st.status === "dead") continue;
    set(key, {
      inFlight: n,
      busySince: st.busySince || Date.now(),
      status: "busy",
    });
  }
}

// ----------------------------------------------------------------- actions

/**
 * The actions of **one** conversation.
 *
 * We make one view per identifier rather than a singleton: that's what lets
 * three columns live in parallel without talking to each other.
 */
/**
 * **Une réponse arrivée après la fin du tour** — l'outil a rendu « en attente »
 * (`wait_human`), l'agent s'est arrêté. Elle part en message ordinaire et dit
 * ce qu'elle tranche : un plan validé une heure plus tard depuis le téléphone
 * reste un plan validé, et l'agent doit l'entendre comme tel.
 */
export function lateAnswer(question: string, plan: boolean, text: string) {
  const what = plan ? `ton plan « ${question} »` : `ta question « ${question} »`;
  return `Réponse à ${what}, donnée après la fin de ton tour (elle est toujours valable) :\n\n${text}`;
}

/** **Ce fil travaille-t-il, ou attend-il une réponse ?** Un tour en vol, une
 *  permission, une question ou un plan ouvert : on ne le range pas. */
export function isBusy(key: string): boolean {
  const s = stateOf(key);
  return s.inFlight > 0 || !!s.permission || !!s.elicitation || !!s.ask;
}

export function streamOf(key: string) {
  return {
    async start(projectId: string) {
      // **Before** the agent, not alongside it: `available_commands_update` is
      // announced once, seconds from now, and a listener that lands after it
      // never hears it again.
      await wire();
      projects.set(key, projectId);
      const st = stateOf(key);
      // Le fil d'un agent autonome a pu tourner sans être ouvert ici : il a l'air
      // prêt, et rien n'en a été relu.
      const unread = isCrew(key) && !loaded.has(key);
      if (!unread && (st.status === "ready" || st.status === "busy")) return;
      set(key, { status: "starting", error: null, failed: false });
      try {
        const info = await agentIpc.start(projectId, key);
        // Avant tout le reste : c'est ce numéro qui décide, jusqu'au prochain
        // démarrage, quelle mort concerne ce fil.
        const epoch = (info as { epoch?: number } | null)?.epoch;
        if (typeof epoch === "number") epochs.set(key, epoch);

        // The agent finds its memory again through `session/load`, and its
        // replay of the history is dropped on the Rust side (`replaying`): we
        // reload our own copy of the transcript, or the screen is empty while
        // it remembers everything.
        if (!loaded.has(key)) {
          loaded.add(key);
          const reopened = info as {
            resumed?: boolean;
            interrupted?: boolean;
            sessionId?: string;
          } | null;
          let saved = await invoke<Entry[]>("transcript_read", {
            projectId,
            conversation: key,
          });
          // **Notre copie n'est écrite qu'en fin de tour.** Un premier tour
          // coupé par une fermeture de l'application n'en laisse aucune : le
          // fil rouvrait vide alors que la session avait dix minutes de
          // travail. On montre alors la fin de la session elle-même, comme à
          // l'adoption d'une session du terminal.
          const sessionId = reopened?.sessionId;
          if (saved.length === 0 && reopened?.resumed && sessionId) {
            saved = await invoke<Entry[]>("session_tail", {
              projectId,
              sessionId,
              limit: 60,
            }).catch(() => [] as Entry[]);
          }
          // Rien ne tourne à l'ouverture : un tour que la session laisse en
          // plein milieu a été coupé. On le dit, plutôt qu'un « prête » qui
          // laisse croire que le travail est fini.
          if (reopened?.interrupted) {
            saved = [...saved, { kind: "error", text: translate("conversation.cutOff"), cutOff: true }];
          }
          // Un fork ou une commande encore « en cours » dans un fil qu'on relit
          // vient forcément d'avant la fermeture : rien ne tourne au démarrage,
          // et les processus sont morts avec l'application. On ne les maquille
          // pas en « terminé » — on ne sait pas où ils en étaient — on dit ce
          // qu'on sait, et le clic mène là où ça s'est arrêté.
          const seed = saved.map((e) => {
            if (e.kind === "fork" && e.state === "running") {
              return { ...e, state: "failed" as const, reason: STOPPED_ON_CLOSE };
            }
            // `seen` avec : une commande d'hier n'a pas à réclamer le bandeau
            // au-dessus du champ de saisie ce matin.
            if (e.kind === "run" && e.state === "running") {
              return { ...e, state: "failed" as const, seen: true };
            }
            return e;
          });
          if (seed.length > 0) {
            // The whole transcript, capped by `MAX_ENTRIES` like any other.
            //
            // A lower ceiling was tried here, on a wrong diagnosis: reopening a
            // project was slow because `agent_start` held the lock for every
            // conversation while it booted, not because of what was drawn. The
            // cap cured nothing and cost something real — you scrolled to the
            // top and your own request wasn't there, so the conversation began
            // in the middle of an answer.
            set(key, {
              entries: [...seed, ...stateOf(key).entries],
              turnStart: seed.length,
            });
          }
        }
        set(key, {
          // Un tour parti d'ailleurs pendant le démarrage (le pont, une autre
          // fenêtre) est déjà compté : « prête » le contredirait.
          status: stateOf(key).inFlight > 0 ? "busy" : "ready",
          resumed: Boolean(info?.resumed),
          // The opening reply already carries the options: no need for one more
          // request to know which models exist.
          config: readConfig(info?.config),
          canSteer: Boolean(info?.steer),
          // Ce qu'il comprend, quand il le dit à l'ouverture ; sinon on garde
          // ce qu'il a annoncé en route.
          ...(Array.isArray(info?.commands) && info.commands.length
            ? { commands: info.commands as StreamState["commands"] }
            : {}),
        });
        // La session demandée n'a pas pu être rouverte : une neuve a pris sa
        // place. On le dit, plutôt que de laisser croire que l'agent se
        // souvient de ce qui précède.
        if (info?.lost === "fork" || info?.lost === "load") {
          push(key, {
            kind: "error",
            text: translate(info.lost === "fork" ? "conversation.forkLost" : "conversation.sessionLost"),
          });
        }
      } catch (e) {
        // `errorText`, not `String`: a JSON-RPC error object through `String`
        // is exactly the `[object Object]` the boundary exists to prevent.
        set(key, { status: "dead", error: errorText(e), failed: true });
        throw e;
      }
    },

    /** On est allé lire la sortie de cette commande : elle quitte le bandeau. */
    seenRun(id: string) {
      markRunSeen(key, id);
    },

    /** Le bandeau se vide de ce qui est fini. Voir `markRunsSeen`. */
    seenRuns() {
      markRunsSeen(key);
    },

    /**
     * Glisse une nouvelle à l'agent **sans jamais le réveiller**.
     *
     * Le jumeau de `steer`, à une chose près qui est tout le sujet : `steer`
     * retombe sur `prompt` quand l'injection est refusée, parce qu'un humain qui
     * écrit veut être lu quoi qu'il arrive. Ici personne n'écrit — c'est une
     * commande qui se termine — et ouvrir un tour pour l'annoncer à un agent au
     * repos coûterait un tour entier, en plein milieu de ton fil, pour une
     * information que le préambule de situation lui donnera gratuitement au
     * prochain message.
     *
     * L'adaptateur refuse déjà de lui-même : `agent_steer` demande
     * `idleBehavior: promptRequired`, donc un tour qui vient de finir rend la
     * main au lieu d'en démarrer un fantôme. On ne rattrape pas ce refus, et
     * c'est la seule différence qui compte.
     *
     * **Rien n'est poussé dans le transcrit.** La nouvelle y est déjà — la ligne
     * de la commande vient de basculer — et l'écrire une seconde fois en
     * message donnerait une phrase que personne n'a tapée sous ton avatar.
     */
    async notify(text: string) {
      const projectId = projects.get(key);
      if (!projectId) return;
      const st = stateOf(key);
      if (!st.canSteer || st.inFlight === 0 || steeredMute.has(key)) return;
      steeredMute.add(key);
      await invoke("agent_steer", { projectId, conversation: key, text }).catch(
        () => {}
      );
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
        /** Pas la personne de ce poste : son nom, affiché avec le message. */
        by?: string;
        steering?: boolean;
        /**
         * The command, when it is one. Its presence implies `bare`: it goes out
         * alone, with no situation at the head — and its result will be marked.
         */
        command?: string;
        /**
         * Personne ne l'a demandé : c'est le balayage qui l'a décidé, et voici
         * sur quelle règle. Marque la ligne, et **supprime l'écho** — voir
         * plus bas.
         */
        auto?: Auto;
      } = {}
    ): Promise<void> {
      // Here too: a prompt sent on a conversation nobody has started yet would
      // race the same way, and its whole turn would arrive to a deaf webview.
      await wire();
      const projectId = projects.get(key);
      if (!projectId) throw new Error("conversation without a project");

      const st = stateOf(key);

      // Un tour a démarré entre le relevé du balayage et ici : on abandonne,
      // on ne met pas en file. Ce qui attend dans la file part plus tard comme
      // un message ordinaire — sans `command`, donc sans compactage réel, et
      // avec le `/compact` en toutes lettres sous l'avatar de l'humain. Le
      // passage suivant est dans une minute et retrouvera le fil au repos.
      if (st.inFlight > 0 && opts.auto) return;

      // A turn is running: we queue rather than cut in. The message stays
      // visible, you can remove it, and it goes at the end.
      if (st.inFlight > 0 && opts.echo !== false) {
        set(key, { queued: [...st.queued, text] });
        return;
      }

      /**
       * **Un compactage automatique n'a pas d'auteur, donc pas de bulle.**
       *
       * L'écho le signait de la main de l'humain : un `/compact` suivi de six
       * lignes de consignes apparaissait sous son avatar, à une heure où il ne
       * touchait pas au clavier. On relit ça un jour plus tard et on cherche
       * quand on l'a écrit. La ligne « auto » plus bas dit le même fait sans
       * mentir sur qui l'a voulu.
       */
      if (opts.echo !== false && !opts.auto) {
        // A task sends a technical prompt; we show the human request.
        said(key, {
          text: opts.echoText ?? text,
          by: opts.by,
          steering: opts.steering,
          command: opts.command,
        });
      }

      // **Ton message d'abord, l'attente ensuite.** Il s'affichait après le
      // démarrage de l'agent — node, puis la session rechargée, plusieurs
      // secondes sur un fil recyclé — et on croyait l'envoi perdu. Ce qui suit
      // peut attendre : c'est à la machine d'attendre, pas à l'humain.

      // **On ne parle pas à un processus qu'on est en train de remplacer.**
      // Le message partirait dans celui qui meurt et le tour ne produirait
      // rien — c'est ce qu'on a vu en poussant le cran des outils puis en
      // écrivant deux secondes après. On attend le fil neuf : ça coûte un
      // démarrage, ça ne perd pas ce qui a été écrit.
      const pending = rebuilds.get(key);
      if (pending) await pending;

      // We don't forbid writing while the agent starts: we keep the message and
      // open the session before sending it.
      if (stateOf(key).status !== "ready" && stateOf(key).status !== "busy") {
        await this.start(projectId);
      }
      // The row opens with the turn, not with a banner: a compaction we asked
      // for announces nothing, and “nothing is happening” is the one thing that
      // must never be shown while something is.
      if (opts.command === COMPACT) {
        set(key, {
          entries: [
            ...stateOf(key).entries,
            { kind: "compact", state: "running", ...(opts.auto ? { auto: opts.auto } : {}) },
          ],
        });
      }
      if (!opts.steering) set(key, { turnStart: stateOf(key).entries.length });
      set(key, { commandTurn: opts.command ?? null });
      // Recadrer un fork le remet au travail : le fil qui l'a ouvert doit
      // cesser de le donner pour terminé, sinon la ligne conseille d'aller lire
      // un compte rendu qui est en train d'être réécrit.
      const parentOfThis = forkOf.get(key);
      if (parentOfThis) markFork(parentOfThis, key, { state: "running" });
      set(key, {
        inFlight: stateOf(key).inFlight + 1,
        busySince: stateOf(key).busySince || Date.now(),
        status: "busy",
      });
      // Counted **before** the send: the broadcast can come back faster than
      // the `invoke` resolves.
      localStarts.set(key, (localStarts.get(key) ?? 0) + 1);
      try {
        // Une commande (`/compact`…) part telle quelle : on n'y colle rien.
        const errors = opts.command ? [] : (unseen.get(key) ?? []);
        await agentIpc.prompt(projectId, key, withUnseen(errors, text), !!opts.command);
        // Seulement celles qui sont parties : le tour a pu en afficher d'autres.
        // Une occurrence retirée par erreur envoyée, et pas par position : le
        // plafond a pu en éjecter pendant l'envoi, et deux erreurs peuvent
        // avoir le même texte.
        if (errors.length) {
          const left = [...(unseen.get(key) ?? [])];
          for (const e of errors) {
            const i = left.indexOf(e);
            if (i >= 0) left.splice(i, 1);
          }
          unseen.set(key, left);
        }
      } catch (e) {
        // The send failed before a turn existed: Rust emitted nothing, the
        // ledger entry will never be consumed — take it back.
        localStarts.set(key, Math.max(0, (localStarts.get(key) ?? 0) - 1));
        const n = Math.max(0, stateOf(key).inFlight - 1);
        set(key, {
          inFlight: n,
          busySince: n === 0 ? 0 : stateOf(key).busySince,
          status: n === 0 ? "ready" : "busy",
        });
        // Un réveil a pris la place pendant la préparation de la situation.
        // L'écho a déjà été écrit. Seul un refus avant envoi autorise à réessayer.
        if (errorText(e) === "un tour est déjà en cours" && !opts.auto) {
          if (n > 0) await this.waitTurn();
          else await new Promise((resolve) => setTimeout(resolve, 50));
          return this.prompt(text, { ...opts, echo: false });
        }
        push(key, { kind: "error", text: errorText(e) });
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
      if (!stateOf(key).inFlight) return Promise.resolve(stateOf(key).lastTurnText);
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
      return projectId ? agentIpc.cancel(projectId, key) : Promise.resolve();
    },

    /**
     * Slips a message **into the running turn**.
     *
     * The real `_session/steering`, and not a second `session/prompt`: that one
     * stacked one turn behind the other, which is not at all the same thing —
     * and it's what we were doing while believing we were doing this.
     *
     * **À la priorité `next`, par un patch de l'adaptateur.** Livré tel quel il
     * glisse à `now`, qui interrompt l'outil en cours et tue souvent le tour
     * (`result_type=user`) ; `next` attend la fin de l'outil et s'insère avant
     * le suivant, sans rien perdre. S'il ne reste plus d'outil à venir, le
     * moteur traite le message juste après le tour, de lui-même : dans ce cas
     * la fin de tour arrive avant la réponse, qui continue de s'afficher avec le
     * fil marqué prêt. Rien n'est perdu, seule la jauge est en avance.
     *
     * Two fallbacks, and they matter as much as the nominal path. If the agent
     * doesn't announce it, or if it answers `promptRequired` — the turn ended
     * between our decision and the message arriving — we send normally.
     * Nothing is lost either way.
     *
     * **Jamais dans un tour de commande, et celui-là n'est pas un repli mais un
     * refus.** Un `/compact` n'est pas une conversation à laquelle on ajoute une
     * phrase : c'est une instruction au harnais, qui réécrit la mémoire du fil.
     * Y glisser un message l'interrompt — `API Error: Request was aborted` — et
     * on perd le compactage sans rien gagner : ce qui est écrit part quand même,
     * mais après, dans la file, ce qui était de toute façon le bon moment.
     *
     * Écrire pendant qu'un compactage tourne est le geste le plus naturel du
     * monde : il dure deux minutes et demie, et on ne va pas regarder l'écran
     * fixement en attendant. C'était donc une panne quotidienne.
     */
    async steer(text: string) {
      const projectId = projects.get(key);
      if (!projectId) return;

      if (
        stateOf(key).canSteer &&
        stateOf(key).inFlight > 0 &&
        !stateOf(key).commandTurn &&
        // Silence depuis le message précédent : voir `steeredMute`. On ne
        // glisse pas dans un tour dont on n'a plus la preuve qu'il vit.
        !steeredMute.has(key)
      ) {
        try {
          steeredMute.add(key);
          const res = await invoke<{ outcome?: string }>("agent_steer", {
            projectId,
            conversation: key,
            text,
            human: true,
          });
          if (res?.outcome === "injected") {
            said(key, { text, steering: true });
            return;
          }
          // Refusé : rien n'est parti, donc rien à attendre — le repli ci-dessous
          // ouvre un tour ordinaire, qui parlera de lui-même.
          steeredMute.delete(key);
        } catch {
          // Unknown method, dead session: we fall back on the normal send.
          steeredMute.delete(key);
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
      const res = await invoke<{ configOptions?: unknown }>("agent_set_config", {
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
      return projectId ? agentIpc.stop(projectId, key) : Promise.resolve();
    },

    answerPermission(optionId: string | null) {
      const p = stateOf(key).permission;
      const projectId = projects.get(key);
      if (!p || !projectId) return;
      void agentIpc.respondPermission(projectId, key, p.requestId, optionId);
      set(key, { permission: null });
    },

    answerElicitation(action: ElicitationAction, content: Record<string, unknown> | null = null) {
      const e = stateOf(key).elicitation;
      const projectId = projects.get(key);
      if (!e || !projectId) return;
      void agentIpc.respondElicitation(projectId, key, e.requestId, action, content);
      set(key, { elicitation: null });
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
      said(key, { text, question: a.question });
      void agentIpc.askDone(key, a.askId);
      void agentIpc.answerAsk(a.askId, text, picked).then((delivered) => {
        if (delivered) return;
        // **Answered after the agent stopped waiting** (a few minutes, see
        // `wait_human`): its turn is over, the question was still on screen.
        // The answer goes out as an ordinary message, saying which question
        // it settles — queued behind a running turn like any other.
        const late = lateAnswer(a.question, !!a.plan, text);
        if (stateOf(key).inFlight > 0) {
          set(key, { queued: [...stateOf(key).queued, late] });
        } else {
          // Already in the transcript, just above: no second bubble.
          void this.prompt(late, { echo: false }).catch(() => {});
        }
      });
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
     * The agent finds its memory again through `session/load`, and we drop
     * its replay (`replaying`, Rust side): without this, you resume a thread
     * and the screen stays empty while it remembers everything.
     */
    seed(entries: Entry[]) {
      if (entries.length === 0) return;
      // Ce qu'on pose ici part aussi sur disque : le relire au démarrage le
      // mettrait deux fois.
      loaded.add(key);
      set(key, { entries, turnStart: entries.length, dropped: 0 });
      void persist(key, entries);
    },

    /**
     * Starting over, for good.
     *
     * We empty the transcript **and its file**, and ask for a new session: the
     * adapter doesn't understand `/clear`, so forgetting on the agent's side
     * goes through here and not through a message it would take for a question.
     */
    async clear() {
      cutWritten.delete(key);
      set(key, {
        entries: [],
        turnStart: 0,
        dropped: 0,
        lastTurnText: "",
        status: "idle",
        // A new session starts on an empty context. Keeping the old number
        // would be the one case where it really would lie.
        usage: {},
      });
      localStorage.removeItem(USAGE(key));
      const projectId = projects.get(key);
      if (!projectId) return;
      await persist(key, []);
      await agentIpc.reset(projectId, key).catch(() => {});
      await this.start(projectId).catch(() => {});
    },
    get: () => stateOf(key),
  };
}

/** The default conversation — the one for tasks and one-off questions. */
export const stream = streamOf(MAIN);

// ------------------------------------------------------------------- hook

export function useAgentStream(key: string = MAIN): StreamState {
  return useSyncExternalStore(
    (l) => {
      listenersOf(key).add(l);
      return () => listenersOf(key).delete(l);
    },
    () => stateOf(key)
  );
}

/**
 * Où en est le tour — sans rien savoir de ce qui s'y dit.
 *
 * `useAgentStream` rend l'état entier, donc réveille son abonné à chaque jeton
 * reçu : c'est ce qu'on veut pour un transcrit qui l'affiche, et c'est un coût
 * pur pour qui attend seulement la fin d'un tour. L'atelier redessinait tout son
 * tableau de tâches à chaque morceau de phrase produit par la tâche en cours.
 *
 * Alors on ne garde ici que ce qui bouge une fois par tour. La valeur rendue est
 * **la même tant que ces champs-là n'ont pas changé** — sans ça
 * `useSyncExternalStore` verrait un nouvel objet à chaque notification et le tri
 * n'aurait servi à rien.
 */
export interface TurnState {
  status: Status;
  inFlight: number;
  busySince: number;
  turnSeq: number;
  lastTurnText: string;
  permission: PermissionRequest | null;
  elicitation: ElicitationRequest | null;
  ask: StreamState["ask"];
}

const turnViews = new Map<string, TurnState>();

function turnViewOf(key: string): TurnState {
  const s = stateOf(key);
  const last = turnViews.get(key);
  if (
    last &&
    last.status === s.status &&
    last.inFlight === s.inFlight &&
    last.busySince === s.busySince &&
    last.turnSeq === s.turnSeq &&
    last.lastTurnText === s.lastTurnText &&
    last.permission === s.permission &&
    last.elicitation === s.elicitation &&
    last.ask === s.ask
  ) {
    return last;
  }
  const view: TurnState = {
    status: s.status,
    inFlight: s.inFlight,
    busySince: s.busySince,
    turnSeq: s.turnSeq,
    lastTurnText: s.lastTurnText,
    permission: s.permission,
    elicitation: s.elicitation,
    ask: s.ask,
  };
  turnViews.set(key, view);
  return view;
}

export function useAgentTurn(key: string = MAIN): TurnState {
  return useSyncExternalStore(
    (l) => {
      listenersOf(key).add(l);
      return () => listenersOf(key).delete(l);
    },
    () => turnViewOf(key)
  );
}

/**
 * L'heure du cache, tenue en un seul endroit — `lib/compactRule`.
 *
 * Elle était écrite ici, et une deuxième fois dans le panneau des fils, et la
 * règle de compactage n'en tenait aucune des deux : elle compactait des fils
 * que le panneau affichait déjà comme froids. Deux copies d'un chiffre, c'est
 * deux moitiés d'application qui peuvent se contredire sans que rien ne le
 * signale.
 */
export { COLD_TTL };

/** A-t-il passé `ttl` sans servir, à cet instant ? */
function isIdleFor(key: string, now: number, ttl: number): boolean {
  const s = stateOf(key);
  // Au travail, chaque appel relance l'heure : un fil qui écrit n'est jamais
  // froid, même si son dernier décompte date.
  if (s.status === "busy") return false;
  const at = s.usage.at;
  return !!at && now - at >= ttl;
}

/**
 * Quels fils, parmi ceux qu'on lui nomme, ont refroidi.
 *
 * **Un crochet pour une liste, et pas un par fil.** Une rangée d'onglets est
 * dessinée par le parent, en une passe : il n'y a pas d'endroit où poser dix
 * `useAgentStream`. Alors celui-ci s'abonne aux dix d'un coup et ne rend qu'un
 * ensemble d'identifiants — l'ensemble reste **le même objet** tant que
 * personne n'a changé d'état, sans quoi le parent se redessinerait à chaque
 * jeton reçu dans n'importe lequel de ses onglets.
 *
 * Deux réveils, parce qu'il y a deux façons de refroidir : le flux, quand un
 * tour se termine et repousse l'échéance, et **l'horloge**, quand il ne se
 * passe précisément rien. Le second est celui qui compte : un fil devient
 * froid en silence, et sans minuteur l'onglet mentirait jusqu'au prochain
 * clic.
 */
const NONE_COLD: ReadonlySet<string> = new Set();

export function useCold(keys: string[]): ReadonlySet<string> {
  return useIdleFor(keys, COLD_TTL);
}

/**
 * Plus d'un jour sans servir : la grille les range en bas, à archiver. Même
 * horloge que le froid, autre échéance.
 */
export const STALE_TTL = 24 * 60 * 60 * 1000;

export function useStale(keys: string[]): ReadonlySet<string> {
  return useIdleFor(keys, STALE_TTL);
}

function useIdleFor(keys: string[], ttl: number): ReadonlySet<string> {
  // Les identifiants ne changent qu'à l'ouverture ou à la fermeture d'un
  // onglet ; le tableau, lui, est reconstruit à chaque rendu du parent. C'est
  // la chaîne qui sert de dépendance, pas le tableau.
  const sig = keys.join("\n");
  const [cold, setCold] = useState<ReadonlySet<string>>(NONE_COLD);

  useEffect(() => {
    const ids = sig ? sig.split("\n") : [];

    const scan = () => {
      const now = Date.now();
      const next = new Set(ids.filter((id) => isIdleFor(id, now, ttl)));
      setCold((prev) =>
        prev.size === next.size && [...next].every((id) => prev.has(id))
          ? prev
          : next
      );
    };

    scan();
    const tick = setInterval(scan, 60_000);
    const offs = ids.map((id) => {
      const set = listenersOf(id);
      set.add(scan);
      return () => set.delete(scan);
    });
    return () => {
      clearInterval(tick);
      offs.forEach((off) => off());
    };
  }, [sig, ttl]);

  return cold;
}
