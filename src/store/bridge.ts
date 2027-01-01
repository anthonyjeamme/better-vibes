import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { agentIpc, type Ask, type ElicitationRequest, type PermissionRequest } from "../agentIpc";
import { archivedLocal, links, onLinked, projectRows, remote } from "./remote";
import { lateAnswer, streamOf } from "./agentStream";
import { inboxThread } from "./inbox";
import { startSlack } from "./slack";
import { startGate } from "./gate";
import * as thread from "./thread";
import * as work from "./work";
import { withPlanNote } from "../lib/planNote";
import { isTalk } from "../lib/process";
import { engage } from "./process";
import { stateOf } from "./embed";
import type { Need } from "../lib/embed";

/**
 * Ce que l'agent vit, porté au téléphone — et ce que le téléphone répond,
 * rendu à l'agent.
 *
 * `remote.ts` dit *ce qui existe* : le poste, ses projets, leurs fils. Ici, ce
 * qui *se passe* : un tour qui part, un tour qui finit, une permission
 * demandée. Seule une fenêtre le porte, sous verrou, comme le battement : les
 * événements arrivent dans toutes, et chacune les écrirait.
 *
 * Une permission fait l'aller-retour entier : l'agent la demande, on l'écrit
 * dans `asks` ; le téléphone remplit `answer` ; on la rend à l'agent par le
 * même chemin qu'un clic sur le PC, et `agent://permission-done` efface la
 * ligne — que la réponse soit venue d'ici ou de là-bas.
 *
 * Un message tapé sur le téléphone arrive dans `requests` ; on l'envoie à
 * l'agent comme s'il avait été tapé ici, puis la ligne disparaît. Seul un échec
 * reste, pour que le téléphone puisse le dire.
 */

/** Ce que le téléphone lit d'un coup d'œil. */
type State = "running" | "ready" | "waiting";

/** Les permissions en vol : la ligne de `asks`, et de quoi répondre à l'agent. */
interface Pending {
  row: string;
  project: string;
  conversation: string;
  requestId: number;
  /** Une demande d'outil MCP (`elicitation/create`) plutôt qu'une permission :
   *  ce qu'on renvoie pour dire oui. Voir `elicit`. */
  elicitation?: { yes: Record<string, unknown> | null };
}
const pending = new Map<string, Pending>();
const key = (conversation: string, requestId: number) => `${conversation}#${requestId}`;

/**
 * La ligne d'une conversation. Un fil ouvert depuis le dernier battement n'y
 * est pas encore : on resynchronise avant de renoncer — mais pas plus d'une
 * fois par demi-minute, sans quoi chaque tour d'un projet *non* activé
 * relancerait tout.
 */
let resynced = 0;
async function link(conversation: string) {
  if (!links.has(conversation) && Date.now() - resynced > 30_000) {
    resynced = Date.now();
    await remote.sync();
  }
  return links.get(conversation);
}

/** Les fils dont un tour tourne : un message du téléphone s'y glisse plutôt
 *  que d'attendre derrière. */
const running = new Set<string>();

/** Aucun tour en cours sur ce poste, à la connaissance du pont. */
export const idle = () => running.size === 0;

/**
 * **Un fil que personne n'a ouvert a quand même une mémoire.**
 *
 * Le déroulé d'une conversation est tenu par la fenêtre qui la suit, et écrit
 * sur le disque en fin de tour (`agentStream.ts`, `persist`). Un message du
 * téléphone pour un projet sans fenêtre — le cas normal d'un poste qui sert —
 * lançait donc un tour dont rien ne gardait la trace : en rouvrant le projet,
 * le fil était vide.
 *
 * Avant d'envoyer, celui qui porte le pont se met donc à suivre le fil, si
 * aucune fenêtre ne montre le projet. Dès qu'une fenêtre l'ouvre, c'est elle
 * qui écrit (`holds_pen`, `agentIpc.rs`).
 */
/** Les projets dont le pont suit au moins un fil : le service y veille au
 *  compactage, que plus aucune fenêtre ne fait pour eux. */
export const followed = new Set<string>();

async function follow(project: string, conversation: string) {
  try {
    if (await invoke<boolean>("project_held", { projectId: project })) return;
    followed.add(project);
    await streamOf(conversation).start(project);
  } catch (e) {
    console.warn("[bridge] follow", e);
  }
}

// Une réponse locale peut arriver pendant que Supabase crée la demande.
const opening = new Map<string, { conversation: string; ready: Promise<void> }>();

function trackAsk(id: string, conversation: string, ready: Promise<void>) {
  ready = ready.catch((e) => console.warn("[bridge] ask", e));
  opening.set(id, { conversation, ready });
  void ready.finally(() => {
    if (opening.get(id)?.ready !== ready) return;
    opening.delete(id);
    if (!pending.has(id) && !questions.has(id)) void setState(conversation, currentState(conversation));
  });
}

const stateWrites = new Map<string, Promise<void>>();

function currentState(conversation: string): State {
  if ([...questions.values(), ...pending.values(), ...opening.values()].some((q) => q.conversation === conversation)) {
    return "waiting";
  }
  return running.has(conversation) ? "running" : "ready";
}

// L'état local change immédiatement. Sur le serveur, la réponse doit être
// lisible avant « prête », et une ancienne écriture ne doit jamais gagner.
function setState(conversation: string, state: State, published?: Promise<void>) {
  thread.late.state(conversation, state);
  const next = (stateWrites.get(conversation) ?? Promise.resolve())
    .then(async () => {
      await published;
      await writeState(conversation, state);
    })
    .catch((e) => console.warn("[bridge] state", e))
    .finally(() => {
      if (stateWrites.get(conversation) === next) stateWrites.delete(conversation);
    });
  stateWrites.set(conversation, next);
  return next;
}

async function writeState(conversation: string, state: State) {
  const c = remote.client();
  const l = await link(conversation);
  if (!c || !l) return;
  const patch: Record<string, unknown> = { state, updated_at: new Date().toISOString() };
  const r = await c.from("conversations").update(patch).eq("id", l.row);
  if (r.error) console.warn("[bridge] state", r.error.message);
}

/**
 * Les réglages d'un fil qu'on laisse choisir au téléphone : le modèle et
 * l'effort, rien d'autre — comme le PC sous le champ (`Conversations.tsx`).
 * **Annoncés par l'agent, jamais devinés** : la liste vient de lui, et
 * l'effort dépend du modèle.
 */
interface Knob {
  id: string;
  name: string;
  currentValue?: string;
  options: { value: string; name: string }[];
}
const KNOBS = ["model", "effort"];
/** L'attente avant de reposer un réglage que l'agent n'a pas pris. */
const RETRY_MS = 3_000;
const knobs = new Map<string, Knob[]>();

function readKnobs(raw: unknown): Knob[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (o): o is Knob =>
        !!o && KNOBS.includes(o.id) && Array.isArray(o.options)
    )
    .sort((a, b) => KNOBS.indexOf(a.id) - KNOBS.indexOf(b.id))
    .map((o) => ({
      id: o.id,
      name: String(o.name ?? o.id),
      ...(typeof o.currentValue === "string" ? { currentValue: o.currentValue } : {}),
      options: o.options.map((x) => ({ value: String(x.value), name: String(x.name ?? x.value) })),
    }));
}

/** Ce qui est écrit dans la base, par fil — pas ce qu'on a seulement appris. */
const published = new Map<string, string>();
/** L'écriture en cours de chaque fil : la suivante attend derrière. */
const publishing = new Map<string, Promise<void>>();

/**
 * Publiés quand ils changent seulement : chaque écriture réveille le téléphone.
 *
 * **Une écriture à la fois par fil, et la dernière annonce gagne.** Deux
 * annonces à la suite — le modèle d'usine à l'ouverture, puis celui qu'on
 * vient de poser — partaient en deux écritures que rien n'ordonnait : la base
 * pouvait garder la première. Et un fil pas encore relié retenait l'annonce
 * comme déjà publiée, donc ne la publiait jamais.
 */
function setKnobs(conversation: string, raw: unknown): Promise<void> {
  const next = readKnobs(raw);
  if (!next.length) return Promise.resolve();
  knobs.set(conversation, next);
  const run = (publishing.get(conversation) ?? Promise.resolve()).then(async () => {
    const now = knobs.get(conversation);
    const text = JSON.stringify(now);
    if (!now || published.get(conversation) === text) return;
    const c = remote.client();
    const l = await link(conversation);
    if (!c || !l) return;
    // Sans `supabase/config.sql`, la colonne n'existe pas : le téléphone
    // n'offre pas de choix, et rien d'autre ne tombe.
    const r = await c.from("conversations").update({ config: now }).eq("id", l.row);
    if (r.error) console.warn("[bridge] config", r.error.message);
    else published.set(conversation, text);
  });
  publishing.set(conversation, run);
  return run;
}

/**
 * Le choix du téléphone, posé avant le message. Le modèle d'abord : c'est lui
 * qui décide quels efforts existent (`config_in`, côté Rust). Un réglage déjà
 * en place n'est pas reposé — ce serait un aller-retour à l'agent pour rien.
 */
async function applyKnobs(project: string, conversation: string, wanted: Record<string, string>) {
  for (const id of KNOBS) {
    const value = wanted[id];
    if (typeof value !== "string" || !value) continue;
    const now = knobs.get(conversation)?.find((k) => k.id === id)?.currentValue;
    if (now === value) continue;
    const set = () =>
      invoke<{ configOptions?: unknown }>("agent_set_config", {
        projectId: project,
        conversation,
        configId: id,
        value,
      });
    try {
      // **Deux essais.** Poser un réglage sur un fil neuf, c'est d'abord
      // démarrer son agent, et sur un poste chargé ce démarrage peut dépasser
      // son délai. Renoncer au premier échec laissait un fil ouvert et vide,
      // son message jamais envoyé.
      const res = await set().catch(async () => {
        await new Promise((r) => setTimeout(r, RETRY_MS));
        return set();
      });
      await setKnobs(conversation, res?.configOptions);
    } catch (e) {
      // Écrire au mauvais modèle sans le dire, c'est ce qu'on veut éviter :
      // le message reste au téléphone, avec la raison.
      throw new Error(`${id === "model" ? "modèle" : "effort"} « ${value} » refusé : ${String(e)}`);
    }
  }
}

async function ask(conversation: string, p: PermissionRequest) {
  const c = remote.client();
  const l = await link(conversation);
  if (!c || !l) return;
  const r = await c
    .from("asks")
    .insert({
      conversation_id: l.row,
      question: p.title || "Permission",
      options: p.options.map((o) => ({
        id: o.optionId,
        label: o.name,
        kind: o.kind ?? "",
      })),
    })
    .select("id")
    .single();
  if (r.error) {
    console.warn("[bridge] ask", r.error.message);
    return;
  }
  pending.set(key(conversation, p.requestId), {
    row: r.data.id,
    project: l.project,
    conversation,
    requestId: p.requestId,
  });
  await setState(conversation, "waiting");
}

/**
 * Un « tu confirmes ? » d'outil MCP, porté au téléphone comme une permission.
 *
 * Mêmes boutons, même table : le téléphone et l'assistant vocal savent déjà y
 * répondre. Seulement « Refuser » quand un oui ne suffit pas (un champ à
 * remplir) : ça, il faut le faire sur le PC — la question le dit.
 */
async function elicit(conversation: string, e: ElicitationRequest) {
  const c = remote.client();
  const l = await link(conversation);
  if (!c || !l) return;
  const yes = e.affirmative ?? null;
  const message = e.params.message || "Confirmation demandée par un outil";
  const r = await c
    .from("asks")
    .insert({
      conversation_id: l.row,
      question: yes ? message : `${message} (champs à remplir sur le PC)`,
      options: [
        ...(yes ? [{ id: "accept", label: "Accepter", kind: "allow_once" }] : []),
        { id: "decline", label: "Refuser", kind: "reject_once" },
      ],
    })
    .select("id")
    .single();
  if (r.error) {
    console.warn("[bridge] elicit", r.error.message);
    return;
  }
  pending.set(key(conversation, e.requestId), {
    row: r.data.id,
    project: l.project,
    conversation,
    requestId: e.requestId,
    elicitation: { yes },
  });
  await setState(conversation, "waiting");
}

/** Répondue — ici ou là-bas : la ligne n'a plus rien à attendre. */
async function done(conversation: string, requestId: number) {
  const k = key(conversation, requestId);
  await opening.get(k)?.ready;
  const p = pending.get(k);
  if (!p) return;
  pending.delete(k);
  const c = remote.client();
  if (!c) return;
  const r = await c.from("asks").delete().eq("id", p.row);
  if (r.error) console.warn("[bridge] ask", r.error.message);
  // L'agent reprend : le tour n'est pas fini, il continue.
  await setState(conversation, currentState(conversation));
}

/** Le téléphone a choisi : on rend la réponse à l'agent. */
function answered(row: string, answer: string | null, by?: string) {
  if (!answer) return;
  const q = [...questions.values()].find((x) => x.row === row);
  if (q) return void answerQuestion(q, answer, by);
  const p = [...pending.values()].find((x) => x.row === row);
  if (!p) return;
  if (p.elicitation) {
    const accept = answer === "accept" && p.elicitation.yes;
    void invoke("agent_respond_elicitation", {
      projectId: p.project,
      conversation: p.conversation,
      requestId: p.requestId,
      action: accept ? "accept" : "decline",
      content: accept ? p.elicitation.yes : null,
    }).catch((e) => console.warn("[bridge] respond", e));
    return;
  }
  void invoke("agent_respond_permission", {
    projectId: p.project,
    conversation: p.conversation,
    requestId: p.requestId,
    optionId: answer,
  }).catch((e) => console.warn("[bridge] respond", e));
}

/**
 * Les questions de nos outils — `ask`, `plan`, `push` —, portées au téléphone
 * dans la même table que les permissions. Ce qui les distingue voyage dans
 * `options` : une permission y a ses choix d.autorisation, une question les siens avec
 * `kind: "ask"`, un plan une seule entrée `kind: "plan"` qui le porte, une
 * publication une entrée `kind: "push"`. Pas de colonne de plus : une base
 * sans migration les reçoit telles quelles.
 *
 * Le téléphone répond en JSON, `{ text, picked }` : ce qui part à l'agent, et
 * l'option prise s'il en a pris une — la même réponse qu'un clic sur le PC.
 */
interface Question {
  row: string;
  project: string;
  conversation: string;
  askId: number;
  question: string;
  plan: boolean;
}
const questions = new Map<string, Question>();
const qkey = (conversation: string, askId: number) => `${conversation}?${askId}`;

function optionsOf(a: Ask) {
  if (a.plan) return [{ id: "plan", label: "Valider", kind: "plan", plan: a.plan }];
  if (a.push)
    return [{ id: "push", label: a.push.repo.name, kind: "push", push: { why: a.push.why } }];
  return a.options.map((o, i) => ({
    id: String(i),
    label: o.label,
    kind: "ask",
    ...(o.hint ? { hint: o.hint } : {}),
  }));
}

async function relayAsk(conversation: string, a: Ask) {
  const c = remote.client();
  const l = await link(conversation);
  if (!c || !l) return;
  const r = await c
    .from("asks")
    .insert({ conversation_id: l.row, question: a.question, options: optionsOf(a) })
    .select("id")
    .single();
  if (r.error) {
    console.warn("[bridge] ask", r.error.message);
    return;
  }
  questions.set(qkey(conversation, a.askId), {
    row: r.data.id,
    project: l.project,
    conversation,
    askId: a.askId,
    question: a.question,
    plan: !!a.plan,
  });
  await setState(conversation, "waiting");
}

/** Tranchée — sur le PC ou d'ici : la ligne n'a plus rien à attendre. */
async function askDone(conversation: string, askId: number) {
  const k = qkey(conversation, askId);
  await opening.get(k)?.ready;
  const q = questions.get(k);
  if (!q) return;
  questions.delete(k);
  const c = remote.client();
  if (!c) return;
  const r = await c.from("asks").delete().eq("id", q.row);
  if (r.error) console.warn("[bridge] ask", r.error.message);
  await setState(conversation, currentState(conversation));
}

/**
 * La réponse du téléphone, rendue comme un clic sur le PC (`answerAsk` dans
 * `agentStream.ts`) : elle entre dans le fil, l'encadré se retire partout, et
 * l'agent la reçoit. Arrivée après son délai d'attente, elle part en message.
 */
async function answerQuestion(q: Question, raw: string, by?: string) {
  let text = raw;
  let picked: number | null = null;
  let voice = false;
  try {
    const v = JSON.parse(raw) as { text?: unknown; picked?: unknown; source?: unknown };
    if (typeof v.text === "string") text = v.text;
    if (typeof v.picked === "number") picked = v.picked;
    voice = v.source === "voice";
  } catch {
    // Une réponse en texte brut reste une réponse.
  }
  if (!text.trim()) return;
  await emit("agent://said", {
    conversation: q.conversation,
    from: "phone",
    said: {
      text,
      phone: true,
      question: q.question,
      ...(voice ? { voice: true } : {}),
      ...(by ? { by } : {}),
    },
  });
  await agentIpc.askDone(q.conversation, q.askId);
  const told = forAgent(text, voice, by);
  const delivered = await agentIpc.answerAsk(q.askId, told, picked).catch(() => false);
  if (delivered) return;
  const late = lateAnswer(q.question, q.plan, told);
  await invoke("agent_prompt", {
    projectId: q.project,
    conversation: q.conversation,
    text: late,
    origin: "phone",
  }).catch((e) => console.warn("[bridge] late answer", e));
}

/**
 * Ce que l'agent lit sous un message venu de l'assistant vocal (le connecteur
 * `supabase/functions/voice`) quand il n'a pas de situation où le dire : une
 * réponse à sa question, un message glissé en cours de tour. Un tour neuf le
 * reçoit dans la situation (`agentIpc.rs`, `VOICE`). Pas une dictée : l'assistant a
 * compris la demande et l'a reformulée. L'humain, lui, voit un badge.
 */
const VOICE_NOTE =
  "(Message reformulé par l'assistant vocal à partir d'une conversation orale ; les noms propres peuvent être approximatifs.)";

function forAgent(text: string, voice: boolean, by?: string) {
  const notes = [by ? authorNote(by) : "", voice ? VOICE_NOTE : ""].filter(Boolean);
  return notes.length ? `${text}\n\n${notes.join("\n")}` : text;
}

/**
 * **Qui parle, quand ce n'est pas la personne de ce poste.**
 *
 * Un projet ouvert à une organisation reçoit des demandes de ses membres
 * (`supabase/access.sql`). La base tamponne chacune avec son auteur ; ici on
 * le dit — à l'humain par un nom dans le fil, à l'agent par une ligne sous le
 * message. L'agent tourne avec le compte et l'identité git de la machine,
 * c'est voulu ; mais il doit savoir à qui il répond.
 *
 * Rien quand l'auteur est le compte du poste : c'est le cas de toujours.
 */
interface Stamped {
  user_id?: string | null;
  actor?: string | null;
  actor_name?: string | null;
}
function authorOf(r: Stamped): string | undefined {
  if (!r.actor || !r.user_id || r.actor === r.user_id) return undefined;
  return r.actor_name?.trim() || "un membre de l'organisation";
}
const authorNote = (by: string) =>
  `(Message de ${by}, membre d'une organisation à qui ce projet est ouvert — pas la personne qui tient ce poste.)`;

/**
 * **La deuxième vérification, côté poste.** La base a déjà refusé ce que le
 * niveau ne permet pas ; elle joint à chaque demande les droits de son auteur
 * à l'instant du dépôt (`rights`). On les relit ici : une demande qui
 * arriverait sans le niveau qu'elle exige — une règle défaite côté base — ne
 * passe pas pour autant.
 *
 * C'est la place d'une vérification indépendante (une liste tenue sur le
 * poste, une signature) le jour où on en voudra une : tout ce qui arrive du
 * téléphone passe par ici avant d'être exécuté.
 *
 * Une base sans `access.sql` n'envoie pas de droits : rien à vérifier.
 */
function refusedHere(r: Request): string | null {
  if (!r.rights || !authorOf(r)) return null;
  if (r.kind === "command") {
    return r.rights.commands ? null : "ce compte n'a pas le droit de lancer des commandes ici";
  }
  const level = r.rights.level ?? 0;
  if (r.kind === "process") {
    const need = { list: 1, read: 1, start: 2, answer: 3 }[String(r.payload.action)] ?? 9;
    return level >= need ? null : "ce compte n'a pas le droit de faire ça ici";
  }
  return level >= 2 ? null : "ce compte n'a pas le droit d'écrire ici";
}

interface Request extends Stamped {
  id: string;
  conversation_id: string | null;
  kind: string;
  project_id?: string;
  /** Les droits de l'auteur au moment du dépôt, tamponnés par la base. */
  rights?: { level?: number; commands?: boolean } | null;
  payload: {
    text?: string;
    images?: string[];
    fresh?: boolean;
    id?: string;
    /** Le modèle, l'effort choisis au téléphone pour ce message. */
    config?: Record<string, string>;
    /** Une demande de l'inbox à faire avancer tout de suite (Slack). */
    inbox?: string;
    /** Le premier message de son fil : il reçoit les instructions du projet. */
    first?: boolean;
    /** Le titre d'un fil ouvert (`fresh`), ou le nouveau nom (`kind: "rename"`). */
    title?: string;
    /** `voice` : déposé par l'assistant vocal, qui reformule ; pas tapé. */
    source?: string;
  } & Record<
    string,
    unknown
  >;
  status: string;
}

/**
 * Les images du téléphone, rapatriées dans le projet.
 *
 * L'agent ne reçoit pas un fichier, il reçoit un chemin — comme pour une image
 * collée sur le PC (`attachments.rs`). On télécharge donc chacune dans
 * `.better-vibes/attachments/`, puis on l'efface du seau : Supabase n'est
 * qu'un passage.
 */
async function fetchImages(project: string, paths: string[]): Promise<string[]> {
  const c = remote.client();
  if (!c || !paths.length) return [];
  const local: string[] = [];
  for (const p of paths) {
    const d = await c.storage.from("attachments").download(p);
    if (d.error) throw new Error(`image introuvable : ${d.error.message}`);
    const name = p.split("/").pop() || "image.jpg";
    local.push(
      await invoke<string>("attachment_write", {
        projectId: project,
        name,
        bytes: Array.from(new Uint8Array(await d.data.arrayBuffer())),
      })
    );
  }
  await c.storage.from("attachments").remove(paths);
  return local;
}

/**
 * Un message du téléphone : on le dit à l'agent.
 *
 * Il apparaît aussi dans le fil sur le PC, par le même événement qu'une autre
 * vue emploie pour dire ce qu'on y a tapé. Émis sous un nom qui n'est celui
 * d'aucune fenêtre : chacune, celle-ci comprise, le pose donc chez elle.
 */
/**
 * **Une demande n'est traitée qu'une fois.** Elle peut arriver deux fois : par
 * le direct, et par la relecture de ce qui attendait au démarrage — les deux
 * se croisent dans les secondes où le pont s'ouvre. Un message envoyé deux fois
 * à l'agent, c'est deux tours ; une note, deux lignes.
 *
 * On la **réserve** donc dans la base avant d'y toucher : `handled_at` ne
 * passe de vide à rempli qu'une fois, et seul celui qui l'a rempli continue.
 * Le verrou local couvre les deux appels partis de cette même fenêtre.
 */
const inflight = new Set<string>();
async function claim(r: Request): Promise<boolean> {
  const c = remote.client();
  if (!c || inflight.has(r.id)) return false;
  inflight.add(r.id);
  // Venue par la porte : pas de ligne à réserver, l'aléa signé l'a déjà
  // rendue unique (`gate.rs`).
  if (direct.has(r.id)) return true;
  const got = await c
    .from("requests")
    .update({ handled_at: new Date().toISOString() })
    .eq("id", r.id)
    .is("handled_at", null)
    .select("id");
  return !got.error && (got.data?.length ?? 0) > 0;
}

/**
 * **Deux chemins, une issue.** Une demande arrive par la base (une ligne de
 * `requests`) ou par la porte du poste (`gate.ts`), sans ligne. Ce qu'on en
 * fait est le même ; seule change la façon de dire comment ça s'est fini :
 * effacer ou marquer la ligne, ou répondre à qui attend à la porte.
 */
export const direct = new Map<string, (ok: boolean, result: unknown) => void>();

/** Réussie : la ligne s'efface (ou garde son résultat, `result`). */
async function succeed(r: Request, result?: unknown) {
  const reply = direct.get(r.id);
  if (reply) {
    direct.delete(r.id);
    return reply(true, result ?? null);
  }
  const c = remote.client();
  if (!c) return;
  if (result === undefined) await c.from("requests").delete().eq("id", r.id);
  else await c.from("requests").update({ status: "done", result }).eq("id", r.id);
}

/** Échouée : la ligne reste, pour que le téléphone puisse le dire. */
async function fail(r: Request, error: string) {
  const reply = direct.get(r.id);
  if (reply) {
    direct.delete(r.id);
    return reply(false, error);
  }
  const c = remote.client();
  if (!c) return;
  await c
    .from("requests")
    .update({ status: "failed", result: { error }, handled_at: new Date().toISOString() })
    .eq("id", r.id);
}

/**
 * **Le fil est-il bien du projet nommé ?** Les droits se vérifient par projet :
 * une demande qui nomme un projet où l'on peut écrire et le fil d'un autre ne
 * doit rien faire. La base le refuse déjà (`requests_stamp`) ; la porte n'a
 * pas de base sur son chemin, on le vérifie donc ici, pour les deux.
 */
const sameProject = (r: Request, local: string) =>
  !!r.project_id && projectRows.get(r.project_id) === local;

/**
 * Une réponse à une question ou une permission, venue par la porte. Par la
 * base, la réponse est écrite dans la ligne de `asks` (`listenAnswers`) ;
 * ici, elle arrive en demande, et la question doit être de ce projet.
 */
async function answer(r: Request) {
  const row = String(r.payload.ask ?? "");
  const said = typeof r.payload.answer === "string" ? r.payload.answer : "";
  if (!row || !said) return fail(r, "réponse vide");
  const of =
    [...questions.values()].find((x) => x.row === row)?.project ??
    [...pending.values()].find((x) => x.row === row)?.project;
  if (!of || !sameProject(r, of)) return fail(r, "aucune question en attente à ce nom");
  answered(row, said, authorOf(r));
  return succeed(r);
}

/** Au-delà, une réponse à voix haute ne les montre plus. */
const PROCESS_IMAGES = 6;

/**
 * Un geste de l'assistant vocal sur un process. C'est `process_act` qui le passe
 * au moteur, comme pour l'agent d'une conversation (`processTools.ts`). Les images
 * partent dans le seau, comme celles d'un fil ; le connecteur en fait des liens.
 */
async function onProcess(r: Request) {
  const project = projectRows.get(r.project_id!)!;
  const { action, process, inputs, task, gate, answer, remarks } = r.payload;
  try {
    const done = await invoke<{ text: string; images?: string[] }>("process_act", {
      projectId: project,
      body: { action, process, inputs, task, gate, answer, remarks, to: "voice" },
    });
    const paths = (done.images ?? []).slice(0, PROCESS_IMAGES);
    const sent = paths.length
      ? await thread.sendImages(project, `process-${r.project_id}`, [paths]).catch((e) => {
          console.warn("[bridge] process images", e);
          return null;
        })
      : null;
    await succeed(r, { text: done.text, images: (sent?.[0] ?? []).filter((i) => i.s) });
  } catch (e) {
    await fail(r, e instanceof Error ? e.message : String(e));
  }
}

/** Le projet de la demande est-il sur ce poste ? Sinon, un autre PC du même
 *  compte s'en charge, et on n'y touche pas — pas même pour la réserver. */
const ours = (r: Request) => !!r.project_id && projectRows.has(r.project_id);

/** Rend `false` quand un message, pris en charge, a échoué (`open` défait
 *  alors le fil qu'il vient de créer), `true` quand il est parti. */
async function handle(r: Request, claimed = false): Promise<boolean | void> {
  const c = remote.client();
  if (!c || r.status !== "pending") return;
  // Par la porte, une demande n'a pas d'autre poste où aller.
  if (direct.has(r.id) && !ours(r)) return fail(r, "projet inconnu sur ce poste");

  const refused = ours(r) ? refusedHere(r) : null;
  if (refused) {
    if (!(await claim(r))) return;
    await fail(r, refused);
    return;
  }

  // Une note, un geste sur une file : réglés ailleurs (`work.ts`), rendus ici.
  if (r.kind === "note" || r.kind === "chain") {
    if (!ours(r) || !(await claim(r))) return;
    const failed = await (r.kind === "note" ? work.onNote(r) : work.onChain(r)).catch((e) =>
      String(e)
    );
    // Pas un projet de ce poste : un autre PC du même compte s'en charge.
    if (failed === "skip") return;
    if (failed) await fail(r, failed);
    else await succeed(r);
    return;
  }

  if (r.kind === "answer") {
    if (!direct.has(r.id) || !(await claim(r))) return;
    return answer(r);
  }
  if (r.kind === "rename") return rename(r);
  if (r.kind === "archive" || r.kind === "unarchive") return archive(r);
  if (r.kind === "search") {
    if (!direct.has(r.id) || !(await claim(r))) return;
    return search(r);
  }
  if (r.kind === "command") return command(r);
  // Une page posée dans un fil : le téléphone demande si elle est joignable.
  // Il ne lance rien, et par la porte seulement — la réponse ne vaut que tout de suite.
  if (r.kind === "embed") {
    if (!direct.has(r.id) || !(await claim(r))) return;
    const needs = Array.isArray(r.payload.needs) ? (r.payload.needs as Need[]).slice(0, 8) : [];
    return stateOf(projectRows.get(r.project_id!)!, needs, true).then(
      (states) => succeed(r, { states }),
      (e) => fail(r, String(e))
    );
  }
  if (r.kind === "process") {
    if (!direct.has(r.id) || !(await claim(r))) return;
    return onProcess(r);
  }
  if (r.kind !== "message") return;
  if (r.payload.inbox) {
    if (!ours(r) || !(await claim(r))) return;
    const failed = await toInbox(r).catch((e) => String(e));
    if (failed) await fail(r, failed);
    else await succeed(r);
    return;
  }
  if (r.payload.fresh) {
    if (!ours(r) || !(await claim(r))) return;
    return open(r);
  }
  // Pas un fil de ce poste : un autre PC du même compte s'en charge.
  const found = [...links.entries()].find(([, l]) => l.row === r.conversation_id);
  if (!found) {
    // Par la porte, personne d'autre ne la prendra : on le dit.
    if (direct.has(r.id)) await fail(r, "conversation inconnue sur ce poste");
    return;
  }
  if (!claimed && !(await claim(r))) return;
  const [conversation, l] = found;
  if (!sameProject(r, l.project)) {
    await fail(r, "cette conversation n'est pas de ce projet");
    return false;
  }
  const typed = r.payload.text?.trim() ?? "";
  const images = r.payload.images ?? [];
  try {
    if (r.payload.config) await applyKnobs(l.project, conversation, r.payload.config);
    // Un changement de modèle seul (le connecteur vocal) : posé, rien à dire
    // à l'agent.
    if (!typed && !images.length) {
      await succeed(r);
      return true;
    }
    // Les chemins à la suite du texte, une ligne chacun : c'est ainsi qu'une
    // image collée sur le PC est donnée à l'agent.
    const paths = await fetchImages(l.project, images);
    const text = [typed, ...paths].filter(Boolean).join("\n\n");
    const voice = r.payload.source === "voice";
    const by = authorOf(r);
    // Un plan affiché après la vérification du connecteur, avant l'arrivée du
    // message : l'agent apprend que ce message n'y répond pas (`planNote.ts`).
    // Un plan encore en route vers la base compte aussi.
    await Promise.all(
      [...opening.values()].filter((o) => o.conversation === conversation).map((o) => o.ready)
    );
    const planOpen = [...questions.values()].some((q) => q.conversation === conversation && q.plan);
    const told = withPlanNote(forAgent(text, voice, by), planOpen);
    // Une conversation rangée : écrire dedans la ressort, comme on rouvre un
    // dossier pour y ajouter une feuille.
    if (archivedLocal.has(conversation)) {
      await invoke("conversation_unarchive", { projectId: l.project, id: conversation });
      archivedLocal.delete(conversation);
      await emit("conversations://changed", { projectId: l.project });
      void remote.sync();
    }
    // Un tour en cours : le message s'y glisse, entre deux outils, comme depuis
    // le PC. S'il vient de finir, l'agent le refuse (`promptRequired`) et on
    // l'envoie normalement.
    // L'étape d'un process : il faut son moteur pour lire la fin de ce tour,
    // même si la tâche était bloquée et ne l'occupait plus.
    if (isTalk(conversation)) engage(l.project);
    await follow(l.project, conversation);
    const steered =
      running.has(conversation) &&
      (await invoke<unknown>("agent_steer", { projectId: l.project, conversation, text: told, human: true })
        .then((r) => JSON.stringify(r).includes("injected"))
        .catch(() => false));
    await emit("agent://said", {
      conversation,
      from: "phone",
      said: {
        text,
        phone: true,
        ...(voice ? { voice: true } : {}),
        ...(by ? { by } : {}),
        ...(steered ? { steering: true } : {}),
      },
    });
    if (!steered) {
      // Un tour neuf : l'indication part dans la situation (`agentIpc.rs`, `VOICE`),
      // le message reste tel qu'il a été déposé. L'auteur, lui, n'a pas de
      // place dans la situation : il part sous le message.
      await invoke("agent_prompt", {
        projectId: l.project,
        conversation,
        text: withPlanNote(by ? forAgent(text, false, by) : text, planOpen),
        origin: voice ? "voice" : "phone",
      });
    }
    await succeed(r);
    return true;
  } catch (e) {
    await fail(r, String(e));
    return false;
  }
}

/**
 * Un message pour une demande de l'inbox, qui part **sans attendre l'humain** :
 * c'est ce que dépose la fonction `slack`. Le fil est celui de la demande
 * (`inboxThread`) — pas d'onglet ; on l'ouvre depuis la liste de l'inbox.
 */
/** Ce que l'humain dit à l'agent de faire des demandes Slack de ce projet. */
const SLACK_RULES = ".better-vibes/slack.md";

async function toInbox(r: Request): Promise<string | void> {
  const project = r.project_id ? projectRows.get(r.project_id) : undefined;
  if (!project) return "projet inconnu sur ce poste";
  const typed = r.payload.text?.trim() ?? "";
  const paths = await fetchImages(project, r.payload.images ?? []);
  // Les instructions du projet pour Slack, en tête du premier message d'un
  // fil : lues à chaque fois, on les change sans republier. Absentes, rien.
  const rules = r.payload.first
    ? await invoke<{ text?: string }>("document_read", { projectId: project, path: SLACK_RULES })
        .then((d) => d.text?.trim() ?? "")
        .catch(() => "")
    : "";
  const text = [rules, typed, ...paths].filter(Boolean).join("\n\n");
  if (!text) return;
  // Un lien fait avant que le réglage existe : l'outil `slack_reply` ne
  // s'annonce qu'aux projets marqués, et il est lu au démarrage de l'agent.
  await invoke("settings_write", { projectId: project, key: "slack", value: "on" });
  const st = streamOf(inboxThread(r.payload.inbox!));
  await st.start(project);
  if (running.has(inboxThread(r.payload.inbox!))) await st.steer(text);
  else await st.prompt(text);
}

/**
 * Un fil renommé de loin (le connecteur vocal) : comme un double-clic sur
 * l'onglet, puis on republie pour que le nom revienne au téléphone.
 */
async function rename(r: Request) {
  const c = remote.client();
  // Pas un fil de ce poste : un autre PC du même compte s'en charge.
  const found = [...links.entries()].find(([, l]) => l.row === r.conversation_id);
  if (!found && direct.has(r.id)) return fail(r, "conversation inconnue sur ce poste");
  if (!c || !found || !(await claim(r))) return;
  const [conversation, l] = found;
  if (!sameProject(r, l.project)) return fail(r, "cette conversation n'est pas de ce projet");
  const title = r.payload.title?.trim().slice(0, 60) ?? "";
  try {
    if (!title) throw new Error("titre vide");
    await invoke("conversation_rename", { projectId: l.project, id: conversation, title });
    await emit("conversations://changed", { projectId: l.project });
    await remote.sync();
    await succeed(r);
  } catch (e) {
    await fail(r, String(e));
  }
}

/**
 * **Archiver, désarchiver, de loin.** Le poste range la conversation
 * (`conversations.rs`) et republie : la marque arrive au téléphone et au
 * connecteur vocal. Refusé pour une conversation qui travaille ou attend une
 * réponse — on ne range pas un dossier ouvert sur le bureau de quelqu'un.
 */
export function busyReason(conversation: string): string | null {
  if (running.has(conversation)) return "elle est en cours : attends la fin du tour";
  const waiting =
    [...questions.values()].some((q) => q.conversation === conversation) ||
    [...pending.values()].some((p) => p.conversation === conversation);
  return waiting ? "elle attend une réponse (plan, question ou permission)" : null;
}

async function archive(r: Request) {
  const found = [...links.entries()].find(([, l]) => l.row === r.conversation_id);
  if (!found && direct.has(r.id)) return fail(r, "conversation inconnue sur ce poste");
  if (!found || !(await claim(r))) return;
  const [conversation, l] = found;
  if (!sameProject(r, l.project)) return fail(r, "cette conversation n'est pas de ce projet");
  try {
    if (r.kind === "archive") {
      const busy = busyReason(conversation);
      if (busy) return fail(r, `pas archivée : ${busy}`);
      await streamOf(conversation).stop();
      await invoke("conversation_archive", { projectId: l.project, id: conversation });
      archivedLocal.add(conversation);
    } else {
      await invoke("conversation_unarchive", { projectId: l.project, id: conversation });
      archivedLocal.delete(conversation);
    }
    await emit("conversations://changed", { projectId: l.project });
    await remote.sync();
    await succeed(r);
  } catch (e) {
    await fail(r, String(e));
  }
}

/** Une recherche dans tout l'historique du poste (la porte seulement : la
 *  base n'en a qu'une copie partielle). Les fils trouvés sont rendus avec
 *  leur ligne, pour que l'appelant les nomme. */
async function search(r: Request) {
  const local = r.project_id ? projectRows.get(r.project_id) : undefined;
  const query = String(r.payload.query ?? "").trim();
  if (!local || !query) return fail(r, "recherche vide");
  try {
    const hits = await invoke<
      { id: string; title: string; archived: boolean; snippet: string; at: number }[]
    >("conversations_search", { projectId: local, query });
    const rowOf = new Map([...links.entries()].map(([k, v]) => [k, v.row]));
    await succeed(
      r,
      hits.map((h) => ({ ...h, row: rowOf.get(h.id) ?? null }))
    );
  } catch (e) {
    await fail(r, String(e));
  }
}

/**
 * Une commande déclarée du projet (`.better-vibes/commands.json`), lancée de
 * loin (le connecteur vocal). On ne transmet que son identifiant et ses
 * valeurs : la ligne lancée est relue dans le fichier, les valeurs validées
 * contre leurs types, sans shell (`commands.rs`). Le résultat revient dans la
 * ligne (`status: "done"`), le connecteur le lit puis l'efface.
 *
 * Une demande périmée n'est pas exécutée : un volet qui bouge seul à la
 * réouverture du PC, des heures après l'avoir demandé, serait pire que rien.
 */
async function command(r: Request) {
  const c = remote.client();
  const project = r.project_id ? projectRows.get(r.project_id) : undefined;
  if (!c || !project || !(await claim(r))) return;
  const expires = Date.parse(String(r.payload.expires ?? ""));
  if (!Number.isFinite(expires) || Date.now() > expires) {
    await fail(r, "demande périmée : pas exécutée");
    return;
  }
  const id = String(r.payload.command ?? "");
  const args = (r.payload.args ?? {}) as Record<string, unknown>;
  try {
    const out = await invoke<unknown>("command_run", { projectId: project, id, args });
    await succeed(r, out ?? null);
  } catch (e) {
    await fail(r, String(e));
  }
}

/**
 * Un fil ouvert depuis le téléphone : l'onglet naît sur le PC comme si on y
 * avait cliqué « + », puis le premier message part comme n'importe quel autre.
 *
 */
async function open(r: Request) {
  const c = remote.client();
  const project = r.project_id ? projectRows.get(r.project_id) : undefined;
  // Pas un projet de ce poste : un autre PC du même compte s'en charge.
  if (!c || !project) return;
  const typed = r.payload.text?.trim() ?? "";
  const title =
    r.payload.title?.trim().slice(0, 60) ||
    typed.split("\n")[0].slice(0, 48) ||
    "Depuis le téléphone";
  // L'identifiant vient du téléphone : c'est à lui qu'il reconnaîtra le fil
  // une fois publié, pour s'y rendre.
  const id = r.payload.id?.match(/^[a-z0-9]+$/) ? r.payload.id : `c${Date.now().toString(36)}p`;
  try {
    await invoke("conversation_create", {
      projectId: project,
      id,
      title,
      after: null,
      pane: null,
      pending: false,
    });
    await emit("conversations://changed", { projectId: project });
    await remote.sync();
    const l = links.get(id);
    if (!l) throw new Error("le nouveau fil n'a pas été publié");
    if (!direct.has(r.id))
      await c
        .from("requests")
        .update({
          conversation_id: l.row,
          payload: { ...r.payload, fresh: false },
        })
        .eq("id", r.id);
    const sent = await handle(
      { ...r, conversation_id: l.row, payload: { ...r.payload, fresh: false } },
      true
    );
    // **Le premier envoi refusé (un modèle inconnu, l'agent qui ne démarre
    // pas) : le fil ne reste pas.** Il restait ouvert et vide, et l'assistant
    // vocal, qui renvoyait, en laissait un de plus à chaque essai.
    if (sent === false) await undo(r, project, id);
  } catch (e) {
    await fail(r, String(e));
  }
}

/**
 * Défait le fil qu'`open` vient de créer. La demande, déjà marquée échouée,
 * est d'abord détachée du fil : la base l'effacerait avec lui
 * (`on delete cascade`), et le téléphone lirait « parti » au lieu de la raison.
 * Venue par la porte, elle n'a pas de ligne : la mise à jour ne touche rien.
 */
async function undo(r: Request, project: string, id: string) {
  const c = remote.client();
  if (c) {
    const d = await c.from("requests").update({ conversation_id: null }).eq("id", r.id);
    if (d.error) console.warn("[bridge] détacher", d.error.message);
  }
  await invoke("agent_stop", { projectId: project, conversation: id }).catch(() => {});
  await invoke("conversation_delete", { projectId: project, id }).catch((e) =>
    console.warn("[bridge] fil vide", String(e))
  );
  await emit("conversations://changed", { projectId: project });
  await remote.sync();
}

/**
 * Ce qui attend : envoyé dans l'ordre.
 *
 * Au démarrage, ce qui est arrivé pendant que le poste était fermé. **Et
 * ensuite toutes les demi-minutes** (`SWEEP_MS`) : le direct n'annonce une
 * demande qu'une fois, et celle qui tombait pendant une coupure du canal, ou
 * pour un fil pas encore relié, restait posée jusqu'au prochain lancement de
 * l'application. La réservation (`claim`) écarte celles qu'on traite déjà.
 */
let sweeping = false;
async function backlog() {
  const c = remote.client();
  if (!c || sweeping) return;
  sweeping = true;
  try {
    const r = await c
      .from("requests")
      .select("*")
      .eq("status", "pending")
      .is("handled_at", null)
      .order("created_at");
    for (const x of (r.data ?? []) as Request[]) await handle(x).catch(() => {});
  } finally {
    sweeping = false;
  }
}
const SWEEP_MS = 30_000;

/**
 * Les demandes qu'une vie précédente du pont avait réservées sans les finir :
 * l'application fermée, ou mise à jour, pendant que l'agent du fil démarrait.
 * Réservées, plus personne ne les reprenait ; elles restaient « en attente »
 * pour toujours, et le fil ouvert pour elles restait vide. Le pont n'a qu'un
 * porteur à la fois : à son démarrage, ce qui est réservé ne l'est plus par
 * personne de vivant.
 */
async function release() {
  const c = remote.client();
  if (!c) return;
  const stale = () =>
    c.from("requests").update({ handled_at: null }).eq("status", "pending").not("handled_at", "is", null);
  const projects = [...projectRows.keys()];
  const rows = [...links.values()].map((l) => l.row);
  if (projects.length) {
    const r = await stale().in("project_id", projects);
    if (r.error) console.warn("[bridge] release", r.error.message);
  }
  if (rows.length) {
    const r = await stale().in("conversation_id", rows);
    if (r.error) console.warn("[bridge] release", r.error.message);
  }
}

let channel: RealtimeChannel | null = null;

/** L'écoute du téléphone — réponses et messages —, rebranchée quand la
 *  session change de client. */
function listenAnswers() {
  const c = remote.client();
  if (!c) return;
  if (channel) void channel.unsubscribe();
  channel = c
    .channel("bridge")
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "asks" },
      (e) => {
        const row = e.new as { id: string; answer: string | null; user_id?: string; answered_by?: string | null; answered_name?: string | null };
        answered(
          row.id,
          row.answer,
          authorOf({ user_id: row.user_id, actor: row.answered_by, actor_name: row.answered_name })
        );
      }
    )
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "requests" }, (e) =>
      void handle(e.new as Request)
    )
    .subscribe();
}

/**
 * Ce qu'une vie précédente du poste a laissé : des permissions que plus aucun
 * agent n'attend, des fils marqués « en cours » que plus rien ne fait tourner.
 * Au démarrage, tout ça est faux — on le remet d'équerre.
 */
async function reset() {
  await remote.sync();
  const c = remote.client();
  const rows = [...links.values()].map((l) => l.row);
  if (!c || !rows.length) return;
  const a = await c.from("asks").delete().in("conversation_id", rows);
  if (a.error) console.warn("[bridge] reset", a.error.message);
  // Seulement les lignes qui en ont besoin : réécrire toutes les conversations
  // à chaque démarrage, c'était autant de messages vers chaque téléphone.
  const s = await c.from("conversations").update({ state: "ready" }).in("id", rows).neq("state", "ready");
  // À part : sans `supabase/transcript.sql`, la colonne n'existe pas, et
  // l'état ci-dessus ne doit pas tomber avec elle.
  await c.from("conversations").update({ activity: null }).in("id", rows).not("activity", "is", null);
  if (s.error) console.warn("[bridge] reset", s.error.message);
  // La fenêtre d'un projet n'est ouverte que si elle se signale : une vie
  // précédente a pu laisser `live` à vrai en s'arrêtant. Les fenêtres
  // ouvertes le remettront d'elles-mêmes dans les trente secondes.
  const projects = [...projectRows.keys()];
  if (projects.length) await c.from("projects").update({ live: false }).in("id", projects).eq("live", true);

  // Les échecs déjà lus n'ont plus rien à dire. Ceux de ce poste seulement :
  // le même compte peut avoir demandé quelque chose à la machine d'un autre,
  // et cet échec-là attend d'être lu sur son téléphone.
  if (projects.length) {
    const f = await c.from("requests").delete().eq("status", "failed").in("project_id", projects);
    if (f.error) console.warn("[bridge] reset", f.error.message);
  }
  // Le fil de chaque conversation, pour que le téléphone ait de quoi lire
  // avant le prochain tour.
  for (const [conversation, l] of links) if (l.kind === "") await thread.seed(conversation);
  await release();
  await backlog();
  setInterval(() => void backlog(), SWEEP_MS);
}

function listenTurns() {
  void agentIpc.onTurnStart((conversation) => {
    running.add(conversation);
    void setState(conversation, currentState(conversation));
  });
  void agentIpc.onTurnEnd((conversation, t) => {
    if (t.remaining) running.add(conversation);
    else running.delete(conversation);
    const published = thread.replied(conversation, t.text ?? "");
    void setState(conversation, currentState(conversation), published);
    if (!t.remaining) void thread.idle(conversation);
  });
}

/**
 * Porte le pont dans cette fenêtre, si aucune autre ne le porte déjà. Le
 * verrou est tenu tant qu'elle vit ; fermée, une autre le reprend.
 */
let started = false;
export function startBridge() {
  if (started) return;
  started = true;
  void navigator.locks.request("better-vibes.remote.bridge", () => {
    listenTurns();
    // Brut, sans le filtre d'`agentIpc.onSaid` : celui-ci tait ce que sa propre
    // fenêtre a dit, et le pont doit tout entendre, y compris lui-même.
    void listen<{
      conversation: string;
      said: { text: string; phone?: boolean; steering?: boolean; by?: string };
    }>("agent://said", (e) => void thread.said(e.payload.conversation, e.payload.said));
    void agentIpc.onEvent((conversation, e) => {
      if (e.kind === "tool") thread.step(conversation, e);
      else if (e.kind === "config") void setKnobs(conversation, e.options);
    });
    setInterval(() => void thread.flush(), 3_000);
    void agentIpc.onConfig((conversation, raw) => void setKnobs(conversation, raw));
    void agentIpc.onSwitched((conversation, info) => void setKnobs(conversation, info.config));
    void agentIpc.onPermission((conversation, p) =>
      trackAsk(key(conversation, p.requestId), conversation, ask(conversation, p))
    );
    void agentIpc.onPermissionDone((conversation, id) => void done(conversation, id));
    void agentIpc.onElicitation((conversation, e) =>
      trackAsk(key(conversation, e.requestId), conversation, elicit(conversation, e))
    );
    void agentIpc.onElicitationDone((conversation, id) => void done(conversation, id));
    void agentIpc.onAsk((conversation, a) =>
      trackAsk(qkey(conversation, a.askId), conversation, relayAsk(conversation, a))
    );
    void agentIpc.onAskDone((conversation, id) => void askDone(conversation, id));
    listenAnswers();
    // Une conversation qui apparaît après le démarrage — projet coché, compte
    // changé — part avec son fil, pas vide jusqu'au prochain tour.
    onLinked((added) => {
      for (const conversation of added) {
        if (links.get(conversation)?.kind === "") void thread.seed(conversation);
        // Ses réglages annoncés avant qu'il soit relié : c'est maintenant
        // qu'ils peuvent partir.
        void setKnobs(conversation, knobs.get(conversation));
        // Relié en plein tour : « en cours » était parti quand il n'y avait
        // pas de ligne, et le téléphone le croirait prêt jusqu'à la fin du
        // tour. Le premier message, lui, part avec le fil (`thread.seed`).
        const state = thread.late.stateOf(conversation);
        if (state) void setState(conversation, state);
      }
    });
    work.startWork();
    startSlack();
    // La porte du poste : ses demandes passent par le même `handle`.
    startGate<Request>((r) => handle(r), direct);
    void reset();
    // Une session qui expire ou qu'on rouvre : l'écoute suit le client.
    setInterval(() => {
      if (channel?.state !== "joined") listenAnswers();
    }, 60_000);
    return new Promise<never>(() => {});
  });
}
