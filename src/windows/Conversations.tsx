import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Archive, ChevronDown, ChevronUp, Columns2, Copy, CornerUpLeft, FileText, Hash, List, ListChecks, ListOrdered, ListX, Mic, NotebookPen, Paperclip, Plus, Repeat, Send, Square, Workflow, X } from "lucide-react";
import ColdNotice from "../components/ColdNotice";
import ContextRing from "../components/ContextRing";
import Elicitation from "../components/Elicitation";
import McpServers from "../components/McpServers";
import {
  useContextMenu,
  type ContextMenuItem,
} from "../components/ContextMenu";
import Select from "../components/Select";
import ThreadFiles from "../components/ThreadFiles";
import { startPush, usePush } from "../store/pushes";
import PushConfirm, { findingText, findingWhere, type Finding, type Pushed } from "../components/PushConfirm";
import SessionPicker, { type PastSession } from "../components/SessionPicker";
import Notes from "../components/Notes";
import Chain from "../components/Chain";
import Process, { Board, RunAlerts } from "../components/Process";
import { isTalk } from "../lib/process";
import { runOfTalk } from "../store/process";
import Modal from "../components/Modal";
import ArchivedConversations from "../components/ArchivedConversations";
import { act as chainAct, peekChain, stakeOf } from "../store/chain";
import Stream, { asksOf } from "../components/Stream";
import TabStrip, { TabGhost } from "../components/TabStrip";
import getClassName from "../lib/classname";
import { niceName } from "../lib/path";
import Composer, { type ComposerHandle } from "../components/composer/Composer";
import { useRefMenu } from "../components/composer/refMenu";
import { translate, useT } from "../i18n";
import { all, CLEAR, LOOP, RENAME, route, suggest } from "../lib/commands";
import { LoopBar, LoopDialog } from "../components/Loop";
import { loop, useLoop } from "../store/loop";
import { loopHook, useLoopHook } from "../store/loopHook";
import { useRemote } from "../store/remote";
import { MIN_MS, micStream, pickMime, releaseMic, wasSilenced } from "../lib/mic";
import { bottom } from "../store/bottom";
import { subscribe } from "../lib/subscribe";
import {
  endRun,
  briefFork,
  linkFork,
  peek,
  spawnFork,
  startRun,
  isBusy,
  streamOf,
  useAgentStream,
  useAgentTurn,
  useCold,
  useStale,
  written,
  type Entry,
} from "../store/agentStream";
import { gitChanged, summarize, threadRows, type GitSummary } from "../lib/threadGit";
import type { Repo } from "../components/CommitConfirm";
import { looking, raise, settle, settleNeeds, useAttention } from "../store/attention";
import { useOpenConversation } from "../store/openConversation";
import { useOpenDoc } from "../store/openDoc";
import { openTaskTab, useOpenTaskTab } from "../store/openTaskTab";
import Document from "../components/Document";
import ConvGrid from "./ConvGrid";
import { isCrew } from "../lib/crew";
import { useCrew } from "../store/crewWatch";
import { leaveWork, useConvView } from "../store/convView";
import Chantiers from "../components/Chantiers";
import styles from "./Conversations.module.scss";

const cn = getClassName(styles);

interface Conversation {
  id: string;
  title: string;
  /** The frame it belongs to: same `pane` = tabs of the same frame. */
  pane: string;
  /** A fresh tab: it's waiting for someone to choose which session to open. */
  pending: boolean;
  color: string;
  /** Empty = an agent thread. `notes` = the project's scratch pad. `doc` = a
   *  file of the repository, opened for reading. */
  kind: string;
  /** Ce que l'onglet montre : le fichier d'un onglet `doc` (relatif à la
   *  racine, en `/`), ou l'identifiant de la tâche d'un onglet `task`. */
  doc: string;
  /** La conversation dont celle-ci a été détachée. Vide pour presque toutes. */
  parent: string;
  /** Protégée du compactage automatique. Voir `conversations.rs`. */
  keep: boolean;
}

/**
 * A short, desaturated palette, in the same key as the rest.
 *
 * Seven choices: enough to tell things apart, too few to hesitate. The first is
 * the neutral one — a conversation doesn't have to be classified to exist.
 */
const PALETTE = [
  { name: "", hex: "#6b6b6b" },
  { name: "vert", hex: "#7fa383" },
  { name: "ambre", hex: "#b8935c" },
  { name: "rouge", hex: "#b86b6b" },
  { name: "bleu", hex: "#6b86b8" },
  { name: "violet", hex: "#9b7fb0" },
  { name: "turquoise", hex: "#6ba8a0" },
];

const hexOf = (name: string) =>
  PALETTE.find((p) => p.name === name)?.hex ?? PALETTE[0].hex;

/**
 * Above this, a paste stops being readable in the field and becomes a block.
 *
 * **Deliberately higher than a terminal's.** Claude Code files a paste from a
 * handful of lines because a terminal cannot show more; our field is a box that
 * grows, and fifteen lines read perfectly well in it. Set too low, the rule
 * would intercept a gesture that already worked — which is the one thing it
 * must not do.
 */
const BLOB_AT = { lines: 30, chars: 2000 };

/**
 * One attachment, waiting above the field.
 *
 * **Its own component because it carries a menu**, and `useContextMenu` is a
 * hook: called inside the `map` it would be a hook in a loop, so one attachment
 * more or less would change how many hooks this field renders. That's the crash
 * React gives you no warning about — it has already shipped once here, hence
 * `scripts/check-hooks.mjs`.
 */
function Chip({
  path,
  thumb,
  onMention,
  onRemove,
}: {
  path: string;
  thumb: string;
  onMention: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const items: ContextMenuItem[] = [
    {
      label: t("conversation.mention"),
      onSelect: onMention,
      icon: <Hash size={13} strokeWidth={1.75} />,
    },
    {
      label: t("conversation.copyPath"),
      onSelect: () => void navigator.clipboard.writeText(path),
      icon: <Copy size={13} strokeWidth={1.75} />,
    },
    "separator",
    {
      label: t("conversation.detach"),
      onSelect: onRemove,
      danger: true,
      icon: <X size={13} strokeWidth={1.75} />,
    },
  ];
  const { open, portal } = useContextMenu(items);

  return (
    <div {...cn("att", { shot: !!thumb })} onContextMenu={open}>
      {/* The body names it, the cross removes it. The whole pill used to be the
          removal — which was surprising, and left nowhere to put the gesture
          that matters more. */}
      <button
        {...cn("attBody")}
        title={`${path}\n\n${t("conversation.mentionHint")}`}
        onClick={onMention}
      >
        {thumb ? (
          <img src={thumb} alt="" />
        ) : (
          <span {...cn("attName")}>{niceName(path)}</span>
        )}
      </button>
      <button {...cn("attX")} title={t("conversation.detach")} onClick={onRemove}>
        <X size={11} strokeWidth={2.5} />
      </button>
      {portal}
    </div>
  );
}

/**
 * What **this** surface knows how to do itself.
 *
 * They never go to the agent: the agent doesn't interpret them, it takes
 * them for text and answers beside the point. Everything else comes from what
 * it **announces** it can do — routing and suggestions are in `lib/commands`,
 * so the two surfaces can no longer diverge.
 */
const LOCAL = [RENAME, CLEAR, LOOP];

/**
 * Ce qui retient un tour de boucle dû, ou `null` s'il peut partir.
 *
 * **Un agent mort ne retient rien.** Au repos, le poste recycle les agents
 * (`agentIpc.rs`, après quelques minutes) : le fil passe à `dead`, et un message le
 * rallume comme si de rien n'était. Le compter comme un obstacle bloquait la
 * boucle après son premier tour, dès que l'intervalle dépassait le délai de
 * recyclage.
 */
function loopBlock(st: ReturnType<typeof peek>): string | null {
  if (st.inFlight > 0) return "loop.waiting";
  if (st.ask) return "loop.blockAsk";
  if (st.permission || st.elicitation) return "loop.blockPermission";
  if (st.status === "starting") return "loop.blockStarting";
  return null;
}

/**
 * Un message sur une ligne, pour une liste.
 *
 * Le **début** : c'est là qu'on demande. La fin est souvent du contexte collé,
 * et un sommaire qui montre la fin de chaque message montre la même chose à
 * chaque ligne.
 *
 * Et il dit quand il a coupé. Une première ligne qui s'arrête net sans rien
 * après se lit comme le message entier — on passe à côté de la bonne entrée
 * parce qu'elle a l'air trop brève pour être elle.
 */
const firstLine = (text: string) => {
  const clean = text.trim();
  const [head = ""] = clean.split("\n");
  const line = head.trim() || clean;
  const cut = line.length > 120 ? line.slice(0, 120) : line;
  return cut === clean ? cut : `${cut}…`;
};

/**
 * Le cadre auquel un onglet appartient.
 *
 * Un cadre porte le nom de la conversation qui l'a fondé, et cette
 * conversation-là a un `pane` **vide** — c'est ce qui laisse les anciens
 * fichiers lisibles sans migration. Lire `c.pane` seul rangerait donc tous les
 * cadres solitaires ensemble, sous la clé `""`.
 */
const paneOf = (c: Conversation) => c.pane || c.id;

/**
 * Les interstices, comme cibles de dépôt.
 *
 * Un onglet lâché **sur un onglet** rejoint son cadre — c'est la règle
 * d'origine, et elle ne sait dire que « avec celui-là ». Il manquait l'autre
 * moitié : lâché **entre** deux cadres, ou contre un bord du plateau, l'onglet
 * ouvre une colonne à cet endroit. C'est le seul geste qui permette d'en créer
 * une ailleurs qu'à la fin.
 *
 * Le préfixe distingue les deux natures de cible dans le même contexte de
 * glisser : `over.id` est soit l'identifiant d'une conversation, soit celui-ci
 * suivi d'un rang de colonne.
 */
const GAP = "gap:";

/**
 * Une zone qui reçoit une colonne.
 *
 * **Toujours montée, jamais cliquable.** On aurait pu ne la faire exister que
 * pendant le geste, puisqu'elle n'a de sens que là — mais les zones de dépôt
 * sont mesurées au **début** du glisser, et une zone née après coup parie sur
 * le fait qu'on la rattrape. Elle n'a de toute façon aucun besoin de recevoir
 * un clic : la détection compare des rectangles mesurés à la position du
 * curseur, elle ne teste rien dans le DOM. Transparente aux clics, elle ne
 * dispute donc jamais la poignée de redimensionnement qu'elle recouvre.
 *
 * **Plus large que ce qu'elle montre.** On vise un interstice, pas un pixel :
 * elle mord sur ses voisines, ce qui ne coûte rien puisqu'elle ne coûte rien.
 *
 * Le trait qu'elle porte paraît dès qu'on soulève un onglet, et pas seulement
 * sous le curseur : ce sont des cibles qu'on ne peut pas deviner, et une cible
 * invisible n'en est pas une.
 */
function Gap({
  at,
  live,
  edge = false,
}: {
  at: number;
  /** Un onglet est en l'air : c'est le seul moment où ces cibles se montrent. */
  live: boolean;
  edge?: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `${GAP}${at}` });
  const zone = (
    <div ref={setNodeRef} {...cn("gap", { hot: isOver, live, edge })} />
  );
  // Entre deux cadres, la poignée fait déjà le repère : on se pose dedans. Au
  // bord du plateau il n'y a rien, donc on apporte son propre point d'ancrage.
  return edge ? <div {...cn("edge")}>{zone}</div> : zone;
}

/**
 * Ce que le curseur désigne : un interstice, sinon l'onglet le plus proche.
 *
 * `closestCenter` seul ne pouvait pas voir les interstices. Ils vont du haut au
 * bas d'une colonne, donc leur centre est à mi-hauteur, très loin de la rangée
 * où l'onglet porté reste accroché — ils auraient perdu contre n'importe quel
 * onglet, toujours. La question posée n'est d'ailleurs pas la même : un
 * interstice se vise **avec le curseur**, on y est ou on n'y est pas.
 *
 * D'où les deux temps, et l'ordre entre eux : le curseur dans un interstice
 * l'emporte, sur quoi que ce soit d'autre ; sinon on retombe sur la règle
 * d'origine, débarrassée des interstices pour qu'elle ne puisse pas en élire un
 * par accident.
 */
const collide: CollisionDetection = (args) => {
  const gap = pointerWithin(args).find((c) => String(c.id).startsWith(GAP));
  if (gap) return [gap];
  return closestCenter({
    ...args,
    droppableContainers: args.droppableContainers.filter(
      (d) => !String(d.id).startsWith(GAP)
    ),
  });
};

/**
 * Ce qui précède le libellé d'un onglet.
 *
 * Nommé ici parce que **deux surfaces le dessinent** : la rangée, et la copie
 * qu'on porte pendant un glisser. Deux versions du même onglet, c'est un
 * onglet qui change d'apparence en le prenant en main.
 *
 * Le bloc-notes porte son icône, les fils portent leur pastille : une couleur
 * ne veut rien dire sur une note — elle ne colore aucun message et ne se
 * choisit nulle part.
 */
function leadOf(c: Conversation, onColor: (color: string) => void) {
  if (c.kind === "notes") return <NotebookPen size={11} strokeWidth={1.75} />;
  // Même raison pour un document : une pastille de couleur sur un fichier du
  // dépôt ne colorerait rien et ne se choisirait nulle part.
  if (c.kind === "doc") return <FileText size={11} strokeWidth={1.75} />;
  // Un enchaînement non plus : il ne parle à personne, il envoie des tâches.
  if (c.kind === "chain") return <ListOrdered size={11} strokeWidth={1.75} />;
  if (c.kind === "process") return <Workflow size={11} strokeWidth={1.75} />;
  // Une tâche : sa couleur, s'il en faut une, est son état — dans la fiche.
  if (c.kind === "task") return <ListChecks size={11} strokeWidth={1.75} />;
  return <ColorDot conv={c} onColor={onColor} />;
}

/**
 * Un nom de fichier tiré de ce qu'on a collé.
 *
 * La première ligne qui dit quelque chose, réduite à ce qui tient dans un nom.
 * `attachment_write` remplace déjà tout le reste par des tirets et pose un
 * horodatage devant ; on lui donne de la matière, il fait le ménage.
 *
 * Le repli sur « collage » n'est pas de la politesse : un pavé qui commence par
 * trente lignes vides existe, et un nom réduit à `.txt` n'en est pas un.
 */
function slug(body: string): string {
  const head = body.split("\n").find((l) => l.trim())?.trim() ?? "";
  // Les accents partent **ici**, pas là-bas : `attachment_write` remplace tout
  // ce qui n'est pas ASCII par un tiret, et « Problème » y devient
  // `Probl-me`. Décomposer puis retirer les diacritiques donne « Probleme »,
  // qui se lit. Le nettoyage appartient à qui connaît la langue du texte.
  const plain = head.normalize("NFD").replace(/\p{M}+/gu, "");
  const clean = plain.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  return clean.slice(0, 48) || "collage";
}

/** Named once: the ring sends it and `route` is asked about it. */
const COMPACT = "/compact";

/**
 * A conversation's thread: its transcript and its field.
 *
 * **It stays mounted even when its tab isn't in front.** Same choice as for
 * browser tabs: you come back to it and the draft, the scroll position and the
 * agent are intact.
 */
function Thread({
  projectId,
  conv,
  visible,
  pending,
  onRename,
  onChoose,
  renderTask,
  onDrop,
  embedded = false,
}: {
  projectId: string;
  /** Dans la vue d'un process : le modèle est celui de l'étape, il ne se
   *  change pas ici, et c'est la vue qui le dit. */
  embedded?: boolean;
  conv: Conversation;
  visible: boolean;
  /** La fiche d'une tâche, rendue par l'atelier. Voir `Conversations`. */
  renderTask?: RenderTask;
  /** Fermer cet onglet, sans rien demander. */
  onDrop: () => void;
  /** A fresh tab: it's waiting to know which session to open. */
  pending: boolean;
  onRename: (title: string) => void;
  onChoose: (
    resume?: PastSession,
    kind?: string,
    doc?: { path: string; name: string },
    /** Un fil neuf lancé dans ce sous-dossier, relatif à la racine. */
    dir?: string
  ) => Promise<void>;
}) {
  const t = useT();
  const s = useAgentStream(conv.id);
  const api = streamOf(conv.id);

  /* **C'est à toi.** Le flux dit quand le tour revient à l'humain (`handed`) ;
     ici, on décide s'il faut le lui dire — pas s'il a l'onglet sous les yeux.
     Le numéro de départ est mémorisé pour ne pas sonner à l'ouverture sur un
     tour fini il y a une heure. */
  const handedAt = useRef(s.handed);
  useEffect(() => {
    if (s.handed === handedAt.current) return;
    handedAt.current = s.handed;
    // Une boucle qui continue n'attend pas l'humain : sonner à chaque tour
    // serait du bruit. Celle qui vient de s'arrêter, si — c'est le minuteur
    // plus bas qui la clôt, et qui sonne.
    if (loop.peek(conv.id)) return;
    // Une étape de process finie n'attend personne : la suite part toute seule.
    if (!embedded && !(visible && looking())) raise(conv.id, "done");
  }, [s.handed, visible, conv.id]);

  /* **La boucle.** Le minuteur est ici, pas chez Claude Code (voir
     `store/loop`). Un tour dû ne part que si l'agent est libre : ni tour en
     vol, ni question, ni permission en attente — sinon il attend, et le
     décompte suivant repart de la fin de ce qui l'occupait. */
  const looped = useLoop(conv.id);
  const [loopOpen, setLoopOpen] = useState(false);
  const [loopDraft, setLoopDraft] = useState("");
  const looping = !!looped;
  // Hors de l'effet : il se relance quand la boucle naît ou meurt, et une fin
  // de tour tombée entre deux relances ne doit pas se perdre.
  const loopSeen = useRef(s.turnSeq);
  const loopVisible = useRef(visible);
  loopVisible.current = visible;
  useEffect(() => {
    if (!looping) return;
    /* **La fin d'un tour se lit sur `turnSeq`, pas sur `handed`.** `handed`
       ne bouge pas quand une relance, une file ou une reconstruction prend la
       suite : la boucle restait alors sur « tour en cours » pour toujours.
       `turnSeq` bouge à chaque fin de tour ; un tour fini **et** plus rien en
       vol, c'est le moment de compter. */
    const tick = () => {
      const st = peek(conv.id);
      if (st.turnSeq !== loopSeen.current && st.inFlight === 0) {
        loopSeen.current = st.turnSeq;
        if (loop.handed(conv.id, st.lastTurnText) && !(loopVisible.current && looking()))
          raise(conv.id, "done");
      }
      const l = loop.peek(conv.id);
      if (!l || l.due === null || Date.now() < l.due) return;
      if (loopBlock(st)) return;
      loop.sent(conv.id);
      void api.prompt(l.text).catch(() => loop.stop(conv.id));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [looping, conv.id]);

  /* **Le lien de la boucle.** Le poste dit à la base si une boucle tourne et
     si l'agent est occupé — c'est ce que l'appelant se voit répondre — et
     écoute les appels. Un appel sans boucle ne lance rien : la base l'a déjà
     refusé. */
  const hook = useLoopHook(conv.id);
  const { email } = useRemote();
  const hookState = !looped ? "off" : s.inFlight > 0 ? "busy" : "idle";
  useEffect(() => {
    if (hook) void loopHook.publish(hook, hookState);
  }, [hook, hookState, email]);
  useEffect(() => {
    if (!hook) return;
    return loopHook.listen(hook, () => loop.fire(conv.id));
  }, [hook, conv.id, email]);


  /* **Une demande de publication s'ouvre d'elle-même**, une fois, quand le fil
     est sous les yeux. Refermée (« Plus tard »), elle reste en attente dans
     l'encadré au-dessus du champ, et l'agent attend toujours. */
  const pushAsk = s.ask?.push ? s.ask : null;
  const [pushOpen, setPushOpen] = useState(false);
  // L'envoi part au clic et la fenêtre se ferme : l'encadré dit qu'il court.
  const pushLive = usePush(projectId, pushAsk?.push?.repo.path ?? "");
  const pushShown = useRef<number | null>(null);
  useEffect(() => {
    if (!pushAsk) return setPushOpen(false);
    if (!visible || pushShown.current === pushAsk.askId) return;
    pushShown.current = pushAsk.askId;
    setPushOpen(true);
  }, [pushAsk, visible]);

  /* Ce que l'agent lit en retour. **« Poussé » en tête, et seulement là** :
     c'est le mot que la description de l'outil lui dit d'attendre. */
  const answerPush = (text: string) => {
    setPushOpen(false);
    catchUp();
    api.answerAsk(text);
  };
  const pushed = (done: Pushed) =>
    answerPush(
      `Poussé : ${done.hashes.length} commit${done.hashes.length > 1 ? "s" : ""} vers ${done.target}` +
        (done.hashes.length ? ` (${done.hashes.join(", ")}).` : ".")
    );
  /* **Un push qui échoue répond à l'agent**, tout de suite : il attendait,
     et l'humain n'avait qu'une capture d'écran pour lui montrer l'erreur.
     Il lit pourquoi, corrige, et redemande `push` lui-même. */
  const notPushed = (done: Pushed | null, error: string | null, lines: string[]) => {
    const why =
      done?.status === "moved"
        ? "Pas poussé : la branche a bougé pendant la relecture. Rien n'est parti ; redemande `push`."
        : done?.status === "behind"
          ? `Pas poussé : ${done.target} a des commits que tu n'as pas. Rien n'est parti ; récupère-les (pull), puis redemande \`push\`.`
          : `Pas poussé : git a échoué. Rien n'est parti.\n\n${(error ?? done?.message ?? "").trim()}`;
    // Ce que git a écrit avant, quand l'erreur ne le reprend pas déjà.
    const said = lines.slice(-15).filter((l) => !why.includes(l));
    answerPush(
      [
        why,
        ...(said.length ? ["", "Dernières lignes de git :", ...said] : []),
        "",
        "Corrige ce qui doit l'être (un hook pre-push qui échoue se lance aussi à la main), commite, puis redemande avec `push`.",
      ].join("\n")
    );
  };
  const declined = (findings: Finding[]) =>
    answerPush(
      [
        "Pas poussé : l'humain a refusé. Rien n'est parti.",
        ...(findings.length
          ? [
              "",
              "Ce que la relecture a relevé :",
              ...findings.map((f) => {
                const where = findingWhere(f);
                return `- [${f.level}] ${where ? `${where} — ` : ""}${findingText(f)}`;
              }),
            ]
          : []),
        "",
        "Corrige ce qui doit l'être, commite, puis redemande avec `push` — ou demande-lui ce qui l'arrête.",
      ].join("\n")
    );

  const blocked = !!(s.permission || s.elicitation || s.ask);
  useEffect(() => {
    if (!blocked) settleNeeds(conv.id);
    else if (!embedded && !(visible && looking())) raise(conv.id, "needs");
  }, [blocked, visible, conv.id]);

  /* Vu, donc lu : l'onglet affiché dans une fenêtre qui a le focus. */
  useEffect(() => {
    if (!visible) return;
    const seen = () => {
      if (looking()) settle(conv.id);
    };
    seen();
    window.addEventListener("focus", seen);
    return () => window.removeEventListener("focus", seen);
  }, [visible, conv.id]);
  // Un onglet fermé n'attend plus personne.
  useEffect(() => () => settle(conv.id), [conv.id]);

  const [draft, setDraft] = useState("");
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [listening, setListening] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  /** The command we refused to send, if there is one. */
  const [refused, setRefused] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  /** What we attached, and its thumbnail when it is an image. */
  const [attached, setAttached] = useState<string[]>([]);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});

  /**
   * The draft of a thread that isn't on screen, serialised.
   *
   * The editor is only mounted for the visible thread — ten open tabs would
   * otherwise hold ten of them, each with its own document and its own
   * listeners. So what it holds is handed back when it goes away, and given
   * back to it when it returns. The thread stays mounted, as it always has;
   * only the field comes and goes.
   */
  const [parked, setParked] = useState<string | null>(null);

  /** Les serveurs MCP du projet, ouverts depuis l'anneau. */
  const [servers, setServers] = useState(false);

  /**
   * Ce qu'on était en train d'écrire, **au-delà de la session**.
   *
   * `onLeave` sauve le brouillon quand l'onglet disparaît, mais il ne se
   * déclenche qu'au démontage : fermer l'application sur l'onglet qu'on
   * regardait mangeait ce qu'on venait d'écrire. `onDraft` fait la même chose
   * une seconde après la dernière touche, et c'est lui qui écrit ici.
   *
   * **Le document sérialisé, pas son texte.** Une première version gardait le
   * texte brut, faute de pouvoir toucher l'éditeur : une image nommée dans le
   * message revenait alors sous son chemin, sans sa vignette. L'état sérialisé
   * transporte déjà les refs et les pavés — il n'y avait aucune structure à
   * inventer, seulement à s'en servir plus souvent.
   */
  const draftKey = `draft:${projectId}:${conv.id}`;
  const keepDraft = useCallback(
    (state: string) => {
      if (state) localStorage.setItem(draftKey, state);
      else localStorage.removeItem(draftKey);
    },
    [draftKey]
  );

  /**
   * Ce qu'on rouvre : ce qui a été mis de côté en partant, sinon ce qui a été
   * gardé en écrivant. Le premier est plus récent quand il existe, puisqu'il
   * date de la seconde où l'onglet a disparu.
   */
  const initial = parked ?? localStorage.getItem(draftKey);

  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  const rec = useRef<MediaRecorder | null>(null);

  // Until a choice is made, we start nothing: launching an agent would create a
  // fresh session, and resuming would no longer make sense. A notes tab
  // **never** starts one — it's a file, not an interlocutor, and an agent
  // started there would spend a whole context on nobody. Un document non plus,
  // et pour exactement la même raison.
  useEffect(() => {
    if (
      pending ||
      conv.kind === "notes" ||
      conv.kind === "doc" ||
      conv.kind === "chain" ||
      conv.kind === "process" ||
      conv.kind === "task"
    )
      return;
    void api.start(projectId).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, conv.id, pending]);

  /**
   * Where you stand in the transcript.
   *
   * One rule only: **you are at the bottom, until you leave it.** You open a
   * conversation at the bottom, you stay there while the agent writes, and the
   * moment you scroll up is the only thing that interrupts all that.
   *
   * Jumping in reaction to React's render doesn't work, and it was tried: when
   * the component has finished rendering, the final height isn't known yet.
   * Fonts aren't loaded, images aren't decoded, code blocks aren't measured. So
   * we jumped to the bottom of a transcript that was still growing right after,
   * and ended up in the middle.
   *
   * Hence the inversion: it isn't React that says when to reposition, it's the
   * **browser**, when the height changes — for any reason at all, including the
   * ones we didn't foresee. A `ResizeObserver` needs to know nothing about the
   * cause, and that is exactly why it's the right tool here.
   */
  const stick = useRef(true);
  const stack = useRef<HTMLDivElement>(null);
  const eye = useRef<ResizeObserver | null>(null);

  /** En bas, tout de suite — sauf si tu es parti lire ailleurs. */
  const pin = useCallback(() => {
    const el = box.current;
    if (!el || !stick.current) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  /**
   * L'observateur se pose sur le cadre **quand le cadre arrive**.
   *
   * Il tenait dans un effet de montage à dépendances vides, et c'était le bug :
   * le cadre n'existe pas toujours quand ce composant se monte. Un onglet neuf
   * montre d'abord le choix de session, le fil n'apparaît qu'ensuite — l'effet
   * observait donc `null`, ne se rejouait jamais, et **tout onglet ouvert au
   * `+` a vécu sans recalage**. Seuls ceux rouverts au démarrage en avaient un,
   * ce qui explique un défaut qu'on n'arrivait pas à reproduire : il dépendait
   * de la façon dont l'onglet était né, pas de ce qu'on y faisait.
   *
   * Une ref de rappel plutôt qu'un effet mieux dépendu : React l'appelle quand
   * l'élément arrive et quand il s'en va, ce qui est exactement la question. Une
   * liste de dépendances, elle, redevient fausse au prochain retour anticipé
   * qu'on ajoutera au-dessus.
   */
  const holdBox = useCallback(
    (el: HTMLDivElement | null) => {
      box.current = el;
      eye.current?.disconnect();
      eye.current = null;
      // Les refs des enfants sont posées avant celle du parent : la pile est
      // déjà là quand on arrive ici.
      if (!el || !stack.current) return;

      // The content for what it becomes, the frame for the window being
      // resized. Writing `scrollTop` changes no geometry: no loop is possible
      // between the two.
      const ro = new ResizeObserver(() => {
        // La barre aussi : un tour qui grandit sous toi change celui où tu es,
        // et aucun événement de défilement ne le dit.
        spy();
        pin();
      });
      ro.observe(stack.current);
      ro.observe(el);
      eye.current = ro;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pin]
  );

  /**
   * Sending hands the transcript back.
   *
   * Scrolling up means taking over, and until now you only handed back by
   * coming down again. But there is a second way, and it's a stronger one:
   * **writing**. You went up to re-read something, you came back to the field,
   * you sent — and your message landed at the bottom of a view that hadn't
   * moved. You then had to go and find what you had just written.
   *
   * Nothing here contradicts the rule; it names the other end of it. Scrolling
   * up says “I'm reading elsewhere”, sending says “I've finished, follow me”.
   * The second is the more explicit of the two — you produced what is at the
   * bottom.
   *
   * **Le drapeau, et le geste.** Le drapeau seul suffisait en théorie — l'entrée
   * arrive, la hauteur change, l'observateur recale — et il ne suffisait pas en
   * pratique : au moment où l'on envoie, on est souvent déjà **au-dessus** du
   * bas sans avoir rien fait pour, parce que le champ a grandi sous les lignes
   * qu'on tapait et a rogné le cadre d'autant. Ce décalage-là ne vient d'aucune
   * croissance à venir, donc rien ne l'aurait rattrapé. On saute donc tout de
   * suite, puis l'observateur s'occupe de ce qui pousse après — le message, la
   * réponse, les images qui se décodent.
   */
  const catchUp = () => {
    stick.current = true;
    pin();
  };

  /**
   * Renvoyer un message dont le tour n'a rien donné.
   *
   * Stable par nécessité, pas par élégance : `Stream` ne redessine une entrée
   * que si ses props ont bougé (voir `EntryView`), et une lambda écrite dans le
   * JSX en serait une neuve à chaque jeton reçu — donc tout le transcrit
   * redessiné, ce que la mémoïsation existe précisément pour éviter. `streamOf`
   * est relu ici plutôt que capturé : il fabrique un objet à chaque appel.
   */
  const resend = useCallback((text: string) => {
    // Renvoyer, c'est envoyer : même reprise en main que `catchUp`, à ceci près
    // qu'on ne peut pas l'appeler d'ici sans rendre cette fonction instable.
    stick.current = true;
    pin();
    void streamOf(conv.id)
      .prompt(text)
      .catch(() => {});
  }, [conv.id, pin]);

  /**
   * Rouvrir un tour sur un message que l'agent a déjà.
   *
   * **Rien n'est envoyé**, et c'est tout l'écart avec `resend` : `echo: false`
   * n'affiche pas de bulle et le texte vide n'ajoute rien à la mémoire de
   * l'agent — seul le préambule de situation part, ce qui suffit à le remettre
   * en route. Retaper « Continue » faisait le même travail en laissant dans le
   * fil une phrase qui ne veut rien dire une fois relue.
   */
  const relaunch = useCallback((text?: string) => {
    stick.current = true;
    pin();
    void streamOf(conv.id)
      .prompt(text ?? "", { echo: false })
      .catch(() => {});
  }, [conv.id, pin]);

  /**
   * Quel tour tu lis, et donc ce que tu as demandé pour l'obtenir.
   *
   * **Lu dans la mise en page, pas dans l'état.** Chaque tour est une vraie
   * boîte portant sa demande (`Stream`, `data-ask`) ; celui où l'on est est
   * celui dont le haut est passé au-dessus du bord et dont le bas ne l'est pas
   * encore. C'est un fait sur l'écran, et l'écran est le seul à le connaître.
   *
   * Vide tant que le message du tour est visible : il n'y a rien à rappeler de
   * ce qu'on peut lire.
   */
  const [reading, setReading] = useState("");

  /**
   * Aller au n-ième tour, ou à celui qu'on lit si `n` est absent.
   *
   * À la main plutôt qu'avec `scrollIntoView` : celui-ci colle la boîte au bord
   * exact, sous la barre, et ignore la marge du fil. Et il prend la main —
   * aller quelque part exprès est justement le geste qui dit « arrête de suivre
   * le bas ».
   */
  const goToTurn = (n?: number) => {
    const el = box.current;
    const content = stack.current;
    if (!el || !content) return;
    const boxes = content.querySelectorAll<HTMLElement>("[data-ask]");
    const edge = el.getBoundingClientRect().top;
    const target =
      n === undefined
        ? [...boxes].find((b) => {
            const r = b.getBoundingClientRect();
            return r.top <= edge + 2 && r.bottom > edge + 2;
          })
        : boxes[n];
    if (!target) return;
    el.scrollTop += target.getBoundingClientRect().top - edge - 10;
    stick.current = false;
    spy();
  };

  const spy = () => {
    const el = box.current;
    const content = stack.current;
    if (!el || !content) return;
    // Deux pixels de jeu : à la frontière exacte les deux rectangles
    // s'arrondissent l'un contre l'autre et la barre clignote au défilement.
    const edge = el.getBoundingClientRect().top + 2;
    let found = "";
    for (const turn of content.querySelectorAll<HTMLElement>("[data-ask]")) {
      const r = turn.getBoundingClientRect();
      if (r.top <= edge && r.bottom > edge) found = turn.dataset.ask ?? "";
    }
    setReading(found);
  };

  /**
   * Le sommaire de la conversation : tes messages, et rien d'autre.
   *
   * Une autre question que celle de la barre. Elle répond « qu'est-ce qui a
   * produit ce que je lis » ; celui-ci répond « où est le moment où j'ai parlé
   * de X ». Deux échelles de la même perte de repères.
   *
   * **Dans l'ordre du fil**, du plus ancien au plus récent : un sommaire qui
   * court à l'envers du document qu'il indexe oblige à retourner le sens de
   * lecture à chaque coup d'œil.
   */
  const asks = asksOf(s.entries);
  const outline = useContextMenu(
    asks.map((text, i) => ({
      label: firstLine(text),
      onSelect: () => goToTurn(i),
    })),
    { anchor: true, disabled: asks.length === 0 }
  );

  /**
   * Monter, c'est prendre la main — et on ne la rend qu'en redescendant.
   *
   * **Ce qu'on ne mesure plus.** La règle disait « collé si le bas est à moins
   * de quatre-vingts pixels », et elle en tirait les deux conclusions à la
   * fois : loin du bas, donc lâché. C'est faux, parce que le fil grandit tout
   * seul. Quand une grosse tranche arrive d'un coup — un bloc de code, un
   * résultat d'outil, un résumé de compactage — la hauteur augmente avant que
   * l'événement de défilement de notre propre recalage ne soit distribué : on
   * lisait alors la nouvelle hauteur avec l'ancienne position, l'écart
   * dépassait quatre-vingts pixels, et **le fil se décrochait tout seul**. Le
   * recalage suivant renonçait, et le message envoyé restait hors de l'écran.
   * D'où l'intermittence : il fallait que la tranche fasse plus de quatre-vingts
   * pixels dans une seule image.
   *
   * **Ce qu'on mesure à la place.** Deux faits distincts, et un seul suffit à
   * décider. Être en bas rattache — c'est un fait sur la position, pas sur la
   * hauteur. Et sinon, on ne lâche que si la position a *reculé* : le contenu
   * qui pousse ne fait jamais remonter le curseur, seul l'humain le fait. Une
   * hauteur qui change ne dit donc plus rien, et c'était bien le problème.
   */
  const kept = useRef(0);
  const follow = () => {
    const el = box.current;
    if (!el) return;
    // « En bas » à quatre-vingts pixels près : au pixel, la règle se défait sur
    // une ligne de trop et ne raccroche plus jamais. Prioritaire sur le reste —
    // un coup de molette vers le haut alors qu'on est déjà en bas ne devrait pas
    // décrocher pour deux pixels.
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) {
      stick.current = true;
    } else if (el.scrollTop < kept.current - 1) {
      stick.current = false;
    }
    kept.current = el.scrollTop;
    spy();
  };

  /**
   * A hidden tab is a `display: none`, and the browser destroys the scroll box
   * there: so you came back to the top of a thread you had left in the middle.
   * The position is kept as you scroll — reading it when the tab disappears
   * would be too late, it already reads zero.
   *
   * Only concerns the one that took over: the others are rendered at the bottom
   * by the general rule, which is exactly what we want.
   *
   * Et l'autre cas est écrit ici aussi, plutôt que laissé à l'observateur :
   * celui qui suivait le bas y revient. Il y revenait déjà — la boîte renaît,
   * sa taille change, le recalage suit — mais une image plus tard, donc visible
   * à l'œil. Ici, c'est avant que ce soit peint.
   */
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !visible) return;
    if (stick.current) pin();
    else el.scrollTop = kept.current;
  }, [visible, pin]);

  /**
   * Attaching means **referencing**. The agent reads the disk: a path is enough
   * for it. A file that already exists is never copied — only the clipboard,
   * which comes from nowhere, is written.
   */
  const attach = useCallback((paths: string[]) => {
    if (paths.length === 0) return;
    // The paths do **not** go into the field: a Windows path is eighty
    // characters, three files drowned the message you were writing. They live
    // beside it, as thumbnails, and join the text on the way out — unless you
    // name one, and then it goes exactly where you named it.
    setAttached((a) => [...new Set([...a, ...paths])]);
    composer.current?.focus();
  }, []);

  /** The clipboard comes from nowhere: it's the only thing we write to disk. */
  const write = useCallback(
    async (name: string, bytes: Uint8Array) =>
      invoke<string>("attachment_write", {
        projectId,
        name,
        bytes: Array.from(bytes),
      }).catch(() => ""),
    [projectId]
  );

  /**
   * Pasted files: written, and handed back so the field can place them.
   *
   * They do **not** join the row. A paste has a caret by definition — you were
   * writing when you did it — and where you pasted is part of what you meant.
   * The row keeps what arrives without one: a drop, the paperclip.
   */
  const onFiles = useCallback(
    async (files: File[]) => {
      const paths: string[] = [];
      for (const f of files) {
        const p = await write(
          f.name || "collage.png",
          new Uint8Array(await f.arrayBuffer())
        );
        if (p) paths.push(p);
      }
      return paths;
    },
    [write]
  );

  /**
   * A wall of text is the same problem as a file, in the same shape: bulky,
   * part of the message, with no business drowning the field. Unlike a file it
   * does **not** go to the row — it becomes a block at the caret, because where
   * you pasted it is part of what you meant.
   *
   * **Nommé d'après ce qu'il contient, et pas `paste.txt`.**
   *
   * Dans le champ, le bloc montre sa première ligne et son nombre de lignes :
   * on sait ce qu'on a collé. Une fois envoyé, il ne reste que le chemin — le
   * fil affiche donc une pastille, et toutes les pastilles s'appelaient
   * pareil. Trois collages dans un tour, trois `paste.txt` : impossible de
   * relire lequel était le log et lequel la configuration.
   *
   * C'est exactement le reproche qu'on a fait aux identifiants de tâche et aux
   * outils sans argument. Le nom est la seule chose qui voyage — alors qu'il
   * dise quelque chose. Il vaut aussi sur le disque, où le dossier des pièces
   * jointes se relit à l'œil.
   */
  const onBlob = useCallback(
    (body: string) => write(`${slug(body)}.txt`, new TextEncoder().encode(body)),
    [write]
  );

  // Drag and drop goes through the window, not through the DOM: it's the only
  // path that gives the **paths** rather than the content.
  //
  // But the event is the **whole window's**: every column on screen receives
  // it. Without arbitration, a drop landed in all three at once. So we compare
  // the cursor's position with this column's frame — only one contains it.
  useEffect(() => {
    if (!visible) return;
    const inside = (p?: { x: number; y: number }) => {
      const r = root.current?.getBoundingClientRect();
      if (!r || !p) return false;
      // The position is in physical pixels, the frame in CSS pixels.
      const x = p.x / window.devicePixelRatio;
      const y = p.y / window.devicePixelRatio;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };

    let stop: (() => void) | undefined;
    let dropped = false;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        const here = inside(
          (e.payload as { position?: { x: number; y: number } }).position
        );
        if (e.payload.type === "over") setOver(here);
        else if (e.payload.type === "leave") setOver(false);
        else if (e.payload.type === "drop") {
          setOver(false);
          if (here) attach(e.payload.paths ?? []);
        }
      })
      // Without this guard, an unmount happening **before** the resolution left
      // the listener in place: every re-render added one, and a single drop
      // ended up copied four times.
      .then((fn) => (dropped ? fn() : (stop = fn)));
    return () => {
      dropped = true;
      stop?.();
    };
  }, [attach, visible]);

  useEffect(() => {
    for (const p of attached) {
      if (p in thumbs) continue;
      // An empty entry marks “no image”: without it we'd ask for the thumbnail
      // again on every render for a file that will never have one.
      setThumbs((t) => ({ ...t, [p]: "" }));
      void invoke<string>("file_thumb", { path: p })
        .then((src) => setThumbs((t) => ({ ...t, [p]: src })))
        .catch(() => {});
    }
  }, [attached, thumbs]);

  const dictate = async () => {
    if (listening) return rec.current?.stop();
    setMicError(null);
    try {
      // The stream is kept open between two dictations, but revalidated: another
      // application may have taken it meanwhile. See `lib/mic`.
      const stream = await micStream();
      const parts: BlobPart[] = [];
      const mime = pickMime();
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
      const since = Date.now();
      mr.ondataavailable = (ev) => ev.data.size && parts.push(ev.data);
      mr.onstop = () => {
        setListening(false);
        // A press too brief isn't a dictation: nothing to say.
        if (Date.now() - since < MIN_MS) return;
        if (wasSilenced(stream)) {
          setMicError(t("conversation.micNothing"));
          return;
        }
        void (async () => {
          try {
            const blob = new Blob(parts, { type: mr.mimeType || mime });
            if (blob.size === 0) throw new Error(t("conversation.nothingRecorded"));
            const audio = Array.from(new Uint8Array(await blob.arrayBuffer()));
            const text = await invoke<string>("voice_transcribe", {
              projectId,
              audio,
              mime: mr.mimeType || mime || "audio/webm",
            });
            // We dictate **into the field**, we don't send: the transcription is
            // imperfect, you must be able to re-read it first.
            if (text) composer.current?.insertText(draft ? ` ${text}` : text);
            composer.current?.focus();
          } catch (e) {
            setMicError(String(e));
          }
        })();
      };
      rec.current = mr;
      mr.start();
      setListening(true);
    } catch (e) {
      setListening(false);
      setMicError(t("conversation.micUnavailable", { error: String(e) }));
    }
  };

  const send = () => {
    // Attachments join the message here: the agent reads the disk, a path is
    // enough for it. So they have no business cluttering the field while you
    // write.
    //
    // **Those you named land where you named them.** A chip in the text is a
    // node; reading the document gives its path in place, and the protocol
    // never learns it existed. The rest are appended at the end, as always.
    const said = composer.current?.read() ?? { text: "", used: [] };
    const rest = attached.filter((p) => !said.used.includes(p));
    const text = [said.text.trim(), ...rest].filter(Boolean).join("\n");
    if (!text) return;

    // Commands first: `/rename Debug` must name it “Debug”, not trigger a title
    // suggestion on the command's text — that's how we ended up with “Rename
    // Debug”.
    const where = route(text, LOCAL, s.commands);
    if (where.to === "local") {
      composer.current?.clear();
      keepDraft("");
      if (where.name === RENAME.name) {
        if (where.arg) onRename(where.arg);
      } else if (where.name === LOOP.name) {
        setLoopDraft(where.arg);
        setLoopOpen(true);
      } else {
        void api.clear();
      }
      return;
    }
    // A command that exists nowhere doesn't go out. Sent, it reached the agent
    // as text and it answered beside the point — with nothing saying the command
    // didn't exist. The draft stays: you fix it, you don't retype it.
    if (where.to === "nowhere") {
      setRefused(where.name);
      return;
    }
    setRefused(null);

    // The first real message gives the tab its name. Suggested, not imposed.
    if (!conv.title.trim() || conv.title === "Untitled") {
      void invoke<string>("conversation_suggest_title", { projectId, text })
        .then(onRename)
        .catch(() => {});
    }

    composer.current?.clear();
    // `clear()` ne repasse pas par `onText` : sans ça le brouillon gardé
    // ressuscitait au redémarrage suivant, sous le message qu'on venait
    // pourtant d'envoyer.
    keepDraft("");
    setAttached([]);
    setThumbs({});
    // Below the three ways out — an answer, a command, a message — because all
    // three put something at the bottom. Above the refusals, which put nothing.
    catchUp();
    // An open question is waiting: the text answers it, and doesn't become one
    // more turn. Otherwise the agent would stay blocked while you talk to it.
    if (s.ask) {
      api.answerAsk(text);
      return;
    }
    // A command owns its whole turn — its answer is *the* answer, and the
    // transcript marks which command produced it. Slipping one into a running
    // turn would attach that answer to someone else's work.
    if (where.command) {
      void api.prompt(text, { command: where.command }).catch(() => {});
      return;
    }

    // Everything else goes in **right away**. A turn isn't a wall: the agent
    // takes the message at the next point where it comes up for air, typically
    // between two tool calls. Waiting for the end made you watch it work on
    // something you'd already corrected.
    //
    // What used to make this unreadable — a message landing in the middle of
    // the text being written — is a rendering problem, and the rendering has
    // handled it since: the entry is marked `steering` and reads as its own
    // thing. `steer` falls back to a normal send if the agent doesn't announce
    // the capability, or if the turn ended in between.
    void api.steer(text).catch(() => {});
  };

  /**
   * `@` nomme une tâche ou un fil — partout, sans condition.
   *
   * La barre restait au menu des commandes, qui la réclame en tête de message :
   * une même touche qui veut dire deux choses selon l'endroit du curseur est une
   * touche qu'il faut expliquer. L'arobase ne dispute rien à personne, donc le
   * geste est le même ici que dans une note.
   *
   * Le même menu, le même crochet, le même `Composer` que là-bas : la puce sait
   * déjà s'ouvrir au clic et rendre son chemin à l'envoi, si bien que l'agent
   * reçoit un fichier qu'il peut lire plutôt qu'un identifiant à quatorze
   * chiffres.
   */
  const refs = useRefMenu({ projectId, editor: composer });

  // The same rule as the one that authorises sending: suggesting one thing and
  // refusing another would be worse than suggesting nothing.
  //
  // Et jamais les deux listes à la fois : elles peuvent maintenant se croiser
  // pour de bon — un brouillon `/dep` propose des commandes, et un `@` tapé
  // ensuite ouvre les références par-dessus. C'est ici que la nôtre s'efface.
  const suggestions =
    dismissed || refs.open ? [] : suggest(draft, LOCAL, s.commands);

  // The highlighted row stays visible: with forty commands, navigating blind
  // below the edge of the list serves no purpose.
  useEffect(() => {
    menu.current?.children[pick]?.scrollIntoView({ block: "nearest" });
  }, [pick, suggestions.length]);

  /**
   * The subagents this turn spawned.
   *
   * **Derived from the entries, never kept in a list of their own** — same rule
   * as everywhere here: a collection comes from its members, so it can't
   * disagree with them. Sliced from `turnStart` because it's the current turn
   * that's being reported on; the earlier ones stay in the transcript, where
   * re-reading belongs.
   *
   * **Here, above the early returns.** This component returns early for a
   * pending tab and for a notes tab: a hook below those would exist on some
   * renders and not others, and React replaces the whole screen with a stack
   * trace. It has shipped once (`scripts/check-hooks.mjs`).
   */
  const subagents = useMemo(
    () =>
      s.entries
        .slice(s.turnStart)
        .filter((e): e is Extract<Entry, { kind: "tool" }> =>
          e.kind === "tool" && !!e.agent
        ),
    [s.entries, s.turnStart]
  );

  /**
   * Les commandes qui réclament encore quelque chose.
   *
   * **Pas le tour, tout le fil** — c'est la différence avec les sous-agents
   * juste au-dessus. Un sous-agent appartient au tour qui l'a lancé et meurt
   * avec lui ; une commande longue lui survit très bien, et c'est même sa
   * définition. La borner au tour l'aurait fait disparaître de l'écran au
   * moment précis où elle commence à être intéressante.
   *
   * Deux façons d'en sortir, et elles se valent : elle tourne encore, ou on
   * n'est pas allé la lire. La lire est ce qui la range — d'où `seen`. Sans
   * cette porte, le bandeau accumulerait toutes les commandes de la journée, et
   * une liste qui ne se vide jamais cesse d'être lue.
   *
   * **La dernière lancée en tête.** Le fil se lit du haut vers le bas, mais pas
   * ce bandeau : il est collé au champ de saisie, on le regarde en écrivant, et
   * ce qu'on vient de lancer est ce qu'on cherche. C'est aussi ce qui fait que
   * replier la liste sur sa première ligne ne cache jamais la commande dont on
   * s'occupe.
   */
  const runs = useMemo(
    () =>
      s.entries
        .filter((e): e is Extract<Entry, { kind: "run" }> =>
          e.kind === "run" && (e.state === "running" || !e.seen)
        )
        // Sans danger : `filter` a déjà rendu un tableau à nous.
        .reverse(),
    [s.entries]
  );

  /**
   * Le bandeau réduit à sa première ligne.
   *
   * **Replié par défaut**, et c'est le sens de la chose : trois commandes
   * empilées au-dessus du champ, ça n'informe plus, ça pousse le fil vers le
   * haut, et il faut les écarter une par une pour récupérer sa place. Repliée,
   * la liste montre la dernière lancée — celle dont on s'occupe — et dit
   * combien attendent derrière. Rien n'est perdu : un clic les rend toutes, et
   * le repli ne range rien, il masque. Ce qui range reste `seen`.
   *
   * Par fil, et pas par commande : c'est une préférence d'affichage, pas un
   * état de la commande, et elle n'a aucune raison de survivre à la fenêtre.
   */
  const [folded, setFolded] = useState(true);

  /**
   * Deux commandes ne se replient pas.
   *
   * La poignée coûte la ligne qu'elle ferait gagner, donc à deux elle ne gagne
   * rien. Et c'est **la même condition** qui décide de la montrer et de plier :
   * plier sans poignée laisserait la seconde commande hors de portée, sans
   * rien à l'écran pour la rappeler.
   */
  const foldable = runs.length > 2;
  const shownRuns = folded && foldable ? runs.slice(0, 1) : runs;

  /**
   * Vider d'un coup, à partir de deux commandes finies.
   *
   * À une seule, le geste existe déjà et il est à trois pixels : c'est la croix
   * de la ligne. Un second bouton pour le même effet, ce serait deux façons de
   * faire la même chose dont l'une est plus loin que l'autre.
   */
  const cleanable = runs.filter((r) => r.state !== "running").length > 1;

  if (pending) {
    return (
      <div {...cn("thread", { hidden: !visible })} ref={root}>
        <SessionPicker
          projectId={projectId}
          onFresh={(dir) => onChoose(undefined, undefined, undefined, dir)}
          onNotes={() => onChoose(undefined, "notes")}
          onChain={() => onChoose(undefined, "chain")}
          onProcess={() => onChoose(undefined, "process")}
          onResume={(session) => onChoose(session)}
          onDoc={(path, name) => onChoose(undefined, "doc", { path, name })}
        />
      </div>
    );
  }

  // A notes tab stops there: no transcript, no field, no agent. It borrows the
  // tab's frame and nothing else.
  if (conv.kind === "notes") {
    return (
      <div {...cn("thread", "notesTab", { hidden: !visible })} ref={root}>
        <Notes projectId={projectId} bare />
      </div>
    );
  }

  // Un enchaînement n'a pas d'agent à lui : chaque tâche part dans son propre
  // fil, lancé par l'atelier. L'onglet écrit les demandes et montre où elles en
  // sont.
  if (conv.kind === "chain") {
    return (
      <div {...cn("thread", "notesTab", { hidden: !visible })} ref={root}>
        <Chain id={conv.id} projectId={projectId} />
      </div>
    );
  }

  // Un process non plus : ses étapes ouvrent chacune leur conversation, à côté.
  // Sans tâche (`doc` vide), l'onglet propose d'en lancer une.
  if (conv.kind === "process") {
    return (
      <div {...cn("thread", "notesTab", { hidden: !visible })} ref={root}>
        <Process
          tab={conv.id}
          projectId={projectId}
          runId={conv.doc}
          visible={visible}
          onRun={(run) => onChoose(undefined, "process", { path: run.id, name: run.title })}
          renderTalk={(id, title) => (
            <Thread
              key={id}
              projectId={projectId}
              conv={{ ...conv, id, title, kind: "", doc: "", parent: "", keep: false }}
              visible={visible}
              pending={false}
              embedded
              onRename={() => {}}
              onChoose={async () => {}}
              onDrop={() => {}}
            />
          )}
        />
      </div>
    );
  }

  // Un document non plus : c'est un fichier du dépôt, en lecture. Même cadre,
  // même glisser d'un volet à l'autre, même réouverture — et rien de plus.
  if (conv.kind === "doc") {
    return (
      <div {...cn("thread", { hidden: !visible })} ref={root}>
        <Document projectId={projectId} path={conv.doc} />
      </div>
    );
  }

  // **Le fil d'une tâche, qui reste une tâche.** L'onglet n'a ni agent ni
  // champ à lui : il montre la fiche de l'atelier, avec ses gestes — ce qu'on
  // y écrit oriente, recadre ou retouche la tâche comme depuis la modale, et la
  // valider la commite. Fermer l'onglet ne touche pas à la tâche.
  if (conv.kind === "task") {
    return (
      <div {...cn("thread", { hidden: !visible })} ref={root}>
        {renderTask?.(conv.doc, onDrop) ?? (
          <div {...cn("gone")}>{t("conversation.taskGone")}</div>
        )}
      </div>
    );
  }

  return (
    /* La couleur de la conversation, passée au fil par une variable plutôt que
     * par une propriété traversant quatre composants. Elle ne pilotait qu'une
     * pastille de neuf pixels ; le fil est là où elle sert. */
    <div
      {...cn("thread", { hidden: !visible })}
      ref={root}
      style={{ ["--convo" as string]: hexOf(conv.color) }}
    >
      {s.permission && (
        <div {...cn("permission")}>
          <div {...cn("what")}>
            {s.permission.title || t("conversation.permission")}
          </div>
          <div {...cn("options")}>
            {s.permission.options.map((o) => (
              <button
                key={o.optionId}
                {...cn(":btn", ":sm")}
                onClick={() => api.answerPermission(o.optionId)}
              >
                {o.name}
              </button>
            ))}
            <button
              {...cn(":btn", ":sm", ":ghost")}
              onClick={() => api.answerPermission(null)}
            >
              Deny
            </button>
          </div>
        </div>
      )}

      {s.elicitation && (
        <Elicitation
          key={s.elicitation.requestId}
          request={s.elicitation}
          onAnswer={(action, content) => api.answerElicitation(action, content)}
        />
      )}

      {/* A refusal carries no text: without this line, the human sees a
          command fail without knowing why. */}
      {s.redirect && (
        <div {...cn("redirect")}>
          <span>
            Direct start refused — “{s.redirect.serviceName}” starts
            from the services panel.
          </span>
          <button
            {...cn(":btn", ":sm")}
            onClick={() => {
              const id = s.redirect?.serviceId;
              api.dismissRedirect();
              if (id) void invoke("service_start", { projectId, id });
            }}
          >
            {t("services.start")}
          </button>
          <button {...cn(":btn", ":sm", ":ghost")} onClick={api.dismissRedirect}>
            {t("common.dismiss")}
          </button>
        </div>
      )}

      <ThreadFiles projectId={projectId} thread={conv.id} />

      <div {...cn("body")} ref={holdBox} onScroll={follow}>
        {/* Ce que tu as demandé pour obtenir ce que tu lis.
         *
         * Elle flotte : l'enveloppe est collante et **haute de zéro pixel**, la
         * barre est en absolu dedans. Une barre qui prendrait sa hauteur
         * pousserait tout le fil vers le bas à l'instant où elle apparaît — le
         * texte sauterait sous l'œil, en plein défilement. */}
        <div {...cn("hereWrap")}>
          {reading && (
            <button
              {...cn("here")}
              title={t("conversation.backToAsk")}
              onClick={() => goToTurn()}
            >
              <CornerUpLeft size={11} strokeWidth={2} />
              <span {...cn("hereText")}>{reading}</span>
            </button>
          )}
        </div>
        {/* The whole transcript in a single element: it's the one whose height
            we observe. Without that level, we'd have to observe every message. */}
        <div {...cn("stack")} ref={stack}>
          {/* We say it rather than hide it: a transcript starting mid-sentence,
              with no explanation, reads as a bug. */}
          {s.trimmed && (
            <p {...cn("trimmed")}>{t("conversation.trimmed")}</p>
          )}
          {s.status === "starting" && s.entries.length === 0 && (
            <p {...cn("waiting")}>{t("conversation.opening")}</p>
          )}
          {s.status === "dead" && (
            <p {...cn("waiting")}>
              {t("conversation.interrupted", {
                error: s.error ?? t("conversation.sessionStopped"),
              })}
            </p>
          )}
          <Stream
            entries={s.entries}
            conversation={conv.id}
            projectId={projectId}
            from={s.dropped}
            /* Le fil affiche, la conversation agit. `prompt` met en file si un
               tour tourne encore — renvoyer ne double jamais un tour. */
            onResend={resend}
            onRelaunch={relaunch}
            live={s.inFlight > 0}
            since={s.busySince}
            ask={
              s.ask?.plan
                ? {
                    title: s.ask.question,
                    plan: s.ask.plan,
                    onAnswer: (text) => {
                      catchUp();
                      api.answerAsk(text);
                    },
                  }
                : undefined
            }
          />
        </div>
      </div>

      {suggestions.length > 0 && (
        <div {...cn("commands")} ref={menu}>
          {suggestions.map((c, i) => (
            <button
              key={c.name}
              {...cn("command", { on: i === pick })}
              onMouseMove={() => setPick(i)}
              onClick={() => composer.current?.setText(`${c.name} `)}
            >
              <span {...cn("cname")}>{c.name}</span>
              <span {...cn("chint")}>{c.hint}</span>
            </button>
          ))}
        </div>
      )}

      {/* A refusal is said where you typed, and it says what exists. Without the
          list, you'd only know you got it wrong — not what to type. */}
      {refused && (
        <p {...cn("refused")} onClick={() => setRefused(null)}>
          {t("conversation.unknownCommand", {
            name: refused,
            list: all(LOCAL, s.commands)
              .map((c) => c.name)
              .join(" · "),
          })}
        </p>
      )}

      {micError && (
        <p {...cn("micError")} onClick={() => setMicError(null)}>
          {micError}
        </p>
      )}

      {/* The agent's question. It really is waiting — its thread is blocked — so
          it comes before everything else. A plan is not here: it is read in
          the thread itself (`Stream`, `ask`), where it doesn't push the
          conversation off a small screen. */}
      {pushAsk?.push && (
        <div {...cn("ask")}>
          <div {...cn("question")}>
            {t("conversation.pushAsked", { repo: pushAsk.push.repo.name })}
            {pushAsk.push.why && <> — {pushAsk.push.why}</>}
          </div>
          <div {...cn("choices")}>
            <button {...cn("choice")} onClick={() => setPushOpen(true)}>
              <span {...cn("clabel")}>
                {pushLive?.state === "running"
                  ? t("git.pushRunning")
                  : pushLive?.state === "refused"
                    ? t("git.pushRefused")
                    : t("conversation.pushOpen")}
              </span>
            </button>
          </div>
          <div {...cn("orelse")}>{t("conversation.orElse")}</div>
        </div>
      )}
      {pushOpen && pushAsk?.push && (
        <PushConfirm
          repo={pushAsk.push.repo}
          projectId={projectId}
          request={{ why: pushAsk.push.why }}
          onClose={() => setPushOpen(false)}
          onPushed={pushed}
          onRefused={notPushed}
          onDecline={declined}
        />
      )}
      {s.ask && !s.ask.plan && !s.ask.push && (
        <div {...cn("ask")}>
          <div {...cn("question")}>{s.ask.question}</div>
          <div {...cn("choices")}>
            {s.ask.options.map((o, i) => (
              <button
                key={o.label}
                {...cn("choice")}
                title={o.hint}
                // Clicking an option is sending too: it puts your answer in
                // the transcript exactly like typing it would.
                onClick={() => {
                  catchUp();
                  api.answerAsk(o.label, i);
                }}
              >
                <span {...cn("clabel")}>{o.label}</span>
                {o.hint && <span {...cn("chint")}>{o.hint}</span>}
              </button>
            ))}
          </div>
          {/* No list of options exhausts what you might want to answer: writing
              in the field answers too, and it's the text that goes. */}
          <div {...cn("orelse")}>{t("conversation.orElse")}</div>
        </div>
      )}

      {/* What the agent intends to do, before having done it. */}
      {s.plan.length > 0 && s.inFlight > 0 && (
        <div {...cn("plan")}>
          {s.plan.map((p, i) => (
            <div key={i} {...cn("step", { [p.status]: true })}>
              <span {...cn("bullet")} />
              {p.text}
            </div>
          ))}
        </div>
      )}

      {/* What it delegated, while it is delegating it.

          Claude Code spawns subagents on its own — we don't mediate that, and
          we can't. What we can do is stop it happening in the dark: folded in
          with the reads and the greps, a subagent that runs for two minutes
          made the turn look like a turn doing nothing.

          Only while something runs, like the plan above: once the turn is over
          the answer is the answer, and how it was reached is in the
          transcript. */}
      {s.inFlight > 0 && subagents.length > 0 && (
        <div {...cn("subs")}>
          {subagents.map((e) => (
            <div key={e.id} {...cn("sub", { done: e.status === "completed" })}>
              <span {...cn("subDot", { [e.status]: true })} />
              <span {...cn("subName")}>{e.title}</span>
              <span {...cn("subKind")}>{e.agent}</span>
            </div>
          ))}
        </div>
      )}

      {/* Ce qui tourne, et ce qui a fini sans qu'on l'ait lu.

          Juste au-dessus du champ : c'est là qu'on regarde en écrivant la
          suite, donc là où « le build a fini » doit arriver. La barre du bas
          dit la même chose mais ailleurs et pour tout le projet — ici, ce sont
          les commandes de ce fil-ci.

          Un clic ouvre la sortie **et** range la ligne : aller lire est la
          seule façon honnête de dire qu'on a vu. */}
      {/* Avant les commandes : c'est une question sur le message qu'on est en
          train d'écrire, pas sur ce qui tourne. */}
      <ColdNotice
        usage={s.usage}
        busy={s.inFlight > 0}
        onCompact={
          s.inFlight === 0 && route(COMPACT, LOCAL, s.commands).to === "agent"
            ? () => void api.prompt(COMPACT, { command: COMPACT })
            : undefined
        }
        /* Le même `/clear` que la commande, et pas une variante : c'est
           `api.clear()` dans les deux cas, donc la même session neuve et le
           même fichier vidé. Le brouillon en cours ne le regarde pas — on
           efface le fil, pas ce qu'on était en train d'écrire. */
        onClear={s.inFlight === 0 ? () => void api.clear() : undefined}
      />

      {runs.length > 0 && (
        <div {...cn("runs")}>
          <div {...cn("runList")}>
            {shownRuns.map((r) => (
              <div key={r.id} {...cn("run", { [r.state]: true })}>
                <button
                  {...cn("runOpen")}
                  title={t("conversation.openLogs")}
                  onClick={() => {
                    bottom.show(r.id, r.name);
                    api.seenRun(r.id);
                  }}
                >
                  <span {...cn("runDot", { [r.state]: true })} />
                  <span {...cn("runName")}>{r.name}</span>
                  <span {...cn("runState")}>
                    {r.state === "running"
                      ? t("conversation.runRunning")
                      : r.state === "done"
                        ? t("conversation.runDone")
                        : t("conversation.runFailed")}
                  </span>
                </button>
                {/* Deux actions, jamais les deux à la fois, et c'est l'état qui
                    décide laquelle a un sens. Arrêter une commande finie
                    n'existe pas ; écarter une commande qui tourne serait la
                    perdre de vue sans l'arrêter, ce qui est le contraire du
                    service rendu. */}
                {r.state === "running" ? (
                  <button
                    {...cn("runAct")}
                    title={t("conversation.stopRun")}
                    onClick={() =>
                      void invoke("service_stop", {
                        projectId,
                        serviceId: r.id,
                      }).catch(() => {})
                    }
                  >
                    <Square size={10} strokeWidth={2.25} />
                  </button>
                ) : (
                  <button
                    {...cn("runAct")}
                    title={t("conversation.dismissRun")}
                    onClick={() => api.seenRun(r.id)}
                  >
                    <X size={12} strokeWidth={2} />
                  </button>
                )}
              </div>
            ))}
          </div>

          {/* Le pied du bandeau : ce qui agit sur la liste entière, et rien qui
              agisse sur une ligne. Il n'existe que s'il porte quelque chose. */}
          {(foldable || cleanable) && (
            <div {...cn("runsFoot")}>
              {/* Ce qui reste dessous, et de quoi le déplier.
                  À deux commandes il n'apparaît pas : la ligne qu'il coûte est
                  celle qu'il ferait gagner, et un bouton qui ne sert à rien est
                  un bouton qu'on lit quand même.

                  Il prend la couleur de l'échec quand il en cache un : c'est le
                  seul des trois états qui appelle un geste, et le replier ne
                  doit pas revenir à l'effacer. */}
              {foldable && (
                <button
                  {...cn("runsMore", {
                    failed:
                      folded && runs.slice(1).some((r) => r.state === "failed"),
                  })}
                  onClick={() => setFolded(!folded)}
                >
                  {folded ? (
                    <ChevronDown size={11} strokeWidth={2} />
                  ) : (
                    <ChevronUp size={11} strokeWidth={2} />
                  )}
                  {folded
                    ? t("conversation.runsMore", { n: runs.length - 1 })
                    : t("conversation.runsLess")}
                </button>
              )}

              {/* Tout ce qui est fini s'en va ; ce qui tourne reste. Aligné sur
                  la colonne des croix, parce que c'est la même action — celle
                  d'une ligne, prise pour toutes. */}
              {cleanable && (
                <button
                  {...cn("runAct", "runsClean")}
                  title={t("conversation.clearRuns")}
                  onClick={() => api.seenRuns()}
                >
                  <ListX size={12} strokeWidth={2} />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {looped && (
        <LoopBar
          convId={conv.id}
          current={looped}
          blocked={loopBlock(s)}
          onOpen={() => {
            setLoopDraft("");
            setLoopOpen(true);
          }}
        />
      )}
      {loopOpen && (
        <LoopDialog
          convId={conv.id}
          current={looped}
          draft={loopDraft}
          onClose={() => setLoopOpen(false)}
        />
      )}

      {/* What will go out at the end of the turn. Visible, removable — or you
          don't know whether the message went, nor what the agent read. */}
      {s.queued.length > 0 && (
        <div {...cn("queued")}>
          {s.queued.map((q, i) => (
            <button
              key={i}
              {...cn("qitem")}
              title={t("conversation.removeQueued")}
              onClick={() => api.unqueue(i)}
            >
              <span {...cn("qtext")}>{q}</span>
              <X size={12} strokeWidth={2} />
            </button>
          ))}
        </div>
      )}

      {/* What we're about to attach. Above the field and as an image when it is
          one: a path doesn't say whether you picked the right capture. */}
      {attached.length > 0 && (
        <div {...cn("attached")}>
          {attached.map((p) => (
            <Chip
              key={p}
              path={p}
              thumb={thumbs[p] ?? ""}
              onMention={() => composer.current?.insertRef(p)}
              onRemove={() =>
                setAttached((list) => list.filter((x) => x !== p))
              }
            />
          ))}
        </div>
      )}

      <div {...cn("compose", { over })}>
        {/* In the field, not beside it: dictating, attaching and writing are the
            same gesture, in the same place. The field keeps their room on
            the right. */}
        <div {...cn("field")}>
          <button
            {...cn("mic", "clip")}
            title={t("conversation.attach")}
            onClick={() =>
              void invoke<string[]>("pick_files")
                .then(attach)
                .catch(() => {})
            }
          >
            <Paperclip size={13} strokeWidth={1.75} />
          </button>
          <button
            {...cn("mic", "loop", { listening: looping })}
            title={t("conversation.loop")}
            onClick={() => {
              setLoopDraft(composer.current?.read().text.trim() ?? "");
              setLoopOpen(true);
            }}
          >
            <Repeat size={13} strokeWidth={1.75} />
          </button>
          <button
            {...cn("mic", { listening })}
            title={t(listening ? "conversation.stopDictate" : "conversation.dictate")}
            onClick={() => void dictate()}
          >
            <Mic size={13} strokeWidth={1.75} />
          </button>
          {/* **Only while it is on screen.** The thread stays mounted — its
              scroll, its agent and its draft depend on it — but ten open tabs
              have no business holding ten editors. What is being written is
              handed back on the way out and returned on the way in. */}
          {visible && (
            <Composer
              handle={composer}
              initial={initial}
              placeholder={t("conversation.write")}
              blobAt={BLOB_AT}
              onText={(text) => {
                setDraft(text);
                setDismissed(false);
                setPick(0);
              }}
              onDraft={keepDraft}
              onSend={send}
              onKey={(e) => {
                // Le menu des références voit la touche d'abord : c'est lui qui
                // suit ce qu'on tape depuis la barre. La navigation ne se
                // dispute pas pour autant — la liste des commandes est vide
                // tant qu'il est ouvert, donc rien en dessous ne s'en saisit.
                if (refs.onKey(e)) return true;
                // While the list is open, it captures navigation: Enter
                // chooses, it doesn't send.
                if (suggestions.length === 0) return false;
                if (e.key === "ArrowDown") {
                  setPick((p) => (p + 1) % suggestions.length);
                  return true;
                }
                if (e.key === "ArrowUp") {
                  setPick(
                    (p) => (p - 1 + suggestions.length) % suggestions.length
                  );
                  return true;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  composer.current?.setText(`${suggestions[pick]?.name ?? ""} `);
                  return true;
                }
                if (e.key === "Escape") {
                  setDismissed(true);
                  return true;
                }
                return false;
              }}
              onFiles={onFiles}
              onBlob={onBlob}
              onLeave={setParked}
            />
          )}
        </div>
        {s.inFlight > 0 && (
          <button
            {...cn(":icon", "act")}
            title={t("conversation.stopTurn")}
            onClick={() => void api.cancel()}
          >
            <Square size={11} strokeWidth={2.5} />
          </button>
        )}
        <button
          {...cn(":icon", "act")}
          title={t("conversation.send")}
          disabled={!draft.trim() && attached.length === 0}
          onClick={send}
        >
          <Send size={13} strokeWidth={1.75} />
        </button>
      </div>

      {refs.portal}

      {/* Below the field, not inside it: these are settings for the coming turn,
          not sending gestures. The knobs are announced by the agent — we only
          show what it says it can set — but the row itself is unconditional,
          because the gauge at its end is always drawn. */}
      <div {...cn("knobs")}>
          {(embedded ? [] : s.config)
            .filter((o) => o.id === "model" || o.id === "effort")
            .map((o) => (
              <Select
                key={o.id}
                title={o.name}
                value={o.currentValue ?? ""}
                options={o.options ?? []}
                onPick={(v) => void api.setConfig(o.id, v)}
              />
            ))}

          {/* At the far right, apart from the knobs: those two are things you
              set, this one is a thing you read — and the one act it offers is
              the answer to what it says.

              Whether `/compact` exists here is asked of `route`, like everywhere
              else — the ring used to hold its own copy of that rule, and the
              two drifted: the ring compacted while the field answered that the
              command didn't exist. One rule, two surfaces (see `commands.ts`).

              Not while a turn runs, though: compacting would queue behind it
              and rewrite the memory under the answer being written. C'est
              **l'entrée** qui s'en va, pas l'anneau : il s'ouvre pendant un
              tour comme le reste du temps, et c'est même là qu'on le regarde. */}
          {/* À gauche de la jauge, et au même écart des réglages : ces deux-là
              sont des choses qu'on règle, ces deux-ci des choses qu'on lit. */}
          <button
            {...cn(":icon", "outline")}
            title={t("conversation.outline")}
            disabled={asks.length === 0}
            onClick={outline.open}
          >
            <List size={13} strokeWidth={1.75} />
          </button>
          {outline.portal}

          <ContextRing
            usage={s.usage}
            onCompact={
              s.inFlight === 0 &&
              route(COMPACT, LOCAL, s.commands).to === "agent"
                ? () => void api.prompt(COMPACT, { command: COMPACT })
                : undefined
            }
            /* La protection vit sur l'anneau parce que c'est la surface qui
               parle déjà de compacter. Une conversation de conception ne doit
               pas se faire résumer pendant qu'on réfléchit, et le seul moment
               où l'on y pense est celui où l'on regarde ce qu'elle pèse. */
            keep={conv.keep}
            onKeep={() =>
              void invoke("conversation_keep", {
                projectId,
                id: conv.id,
                keep: !conv.keep,
              }).catch(() => {})
            }
            /* Les serveurs MCP, pour la raison écrite dans `ContextRing` : une
               liste d'outils est du contexte, et c'est ici qu'on regarde ce que
               la conversation occupe. */
            onServers={() => setServers(true)}
          />
        </div>

        {servers && (
          <McpServers projectId={projectId} onClose={() => setServers(false)} />
        )}
      </div>
  );
}

/**
 * A tab's colour dot, and its palette.
 *
 * The dot lives in the tab's `lead`: it is both what you read and what you
 * click, and it avoids one more button.
 *
 * The palette, though, can't live there. A tab row **scrolls and clips** what
 * overflows — that's what lets it carry fifteen without squeezing them, and it
 * isn't negotiable. A panel placed under the dot in `absolute` therefore fell
 * outside the frame: clipped it showed nothing, and its height lengthened the
 * row's scrollable area, hence the empty frame that appeared at the other end.
 * It wasn't a missing `z-index`: no value gets a child out of a parent that
 * clips.
 *
 * So it goes into a portal, like the context menu, and places itself from the
 * dot's **real rectangle**. Outside the flow, it knows nothing of what carries
 * it; that is precisely what we want.
 */
function ColorDot({
  conv,
  onColor,
}: {
  conv: Conversation;
  onColor: (c: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const dot = useRef<HTMLButtonElement>(null);
  /* **Le point tourne quand le fil travaille.** Le tour, pas le transcrit :
     `useAgentTurn` ne redessine qu'au début et à la fin d'un tour, pas à chaque
     jeton — une rangée de dix onglets n'a pas à suivre dix flux. */
  const busy = useAgentTurn(conv.id).inFlight > 0;
  const palette = useRef<HTMLDivElement>(null);

  /** Stuck to the dot: measured, never inferred from a parent. */
  const place = useCallback(() => {
    const anchor = dot.current;
    const el = palette.current;
    if (!anchor || !el) return;

    const M = 8;
    const a = anchor.getBoundingClientRect();
    const r = el.getBoundingClientRect();

    // Centred on the dot, then brought back into the frame: the first tab of a
    // frame is a few pixels from the window's left edge.
    const x = Math.min(
      Math.max(M, a.left + a.width / 2 - r.width / 2),
      window.innerWidth - r.width - M
    );
    // Below, unless there's no room left — then above.
    const under = a.bottom + 7;
    const y =
      under + r.height > window.innerHeight - M ? a.top - r.height - 7 : under;

    el.style.left = `${Math.max(M, x)}px`;
    el.style.top = `${Math.max(M, y)}px`;
    el.style.visibility = "visible";
  }, []);

  // Measured then realigned, before paint: otherwise you'd see it jump from
  // the corner.
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);

    // A palette closes when you click elsewhere, not when the mouse moves away:
    // aiming at a dot takes you out of the frame just before the click. And
    // “elsewhere” is now two places, since the panel is no longer inside the
    // dot.
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!dot.current?.contains(t) && !palette.current?.contains(t)) close();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close();

    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", esc, true);
    // We **follow**, we don't close. A context menu has no anchor and therefore
    // only has closing; this one has one, and the thread scrolls on its own
    // while the agent writes — a palette closing behind its back would be
    // stolen attention for a choice you were in the middle of making.
    document.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", away, true);
      document.removeEventListener("keydown", esc, true);
      document.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", close);
    };
  }, [open, place]);

  return (
    <>
      <button
        ref={dot}
        {...cn("dot", { busy })}
        style={{ ["--dot" as string]: hexOf(conv.color) }}
        title={busy ? t("conversation.busyDot") : t("conversation.colour")}
        onClick={() => setOpen((v) => !v)}
      >
      </button>

      {open &&
        createPortal(
          <div {...cn("palette")} ref={palette}>
            {PALETTE.map((p) => (
              <button
                key={p.name || "neutre"}
                {...cn("swatch", { on: p.name === conv.color })}
                style={{ background: p.hex }}
                title={p.name || "neutre"}
                onClick={() => {
                  setOpen(false);
                  onColor(p.name);
                }}
              />
            ))}
          </div>,
          document.body
        )}
    </>
  );
}

/**
 * Moves a tab to position `to` **among those of its frame**.
 *
 * It's the exact copy of `conversation_move` on the Rust side. A copy, yes:
 * the gesture must show before the disk is written, and for that you have to
 * know here what the file will be worth over there. The price of an immediate
 * answer is knowing the rule on both sides — if one changes, the other
 * follows.
/**
 * A tab identifier, drawn here.
 *
 * The clock alone isn't enough: two tabs opened in the same millisecond would
 * carry the same name, and since we're the ones putting them in the list
 * without waiting for the disk, the collision would show immediately — two
 * entries, one key. The counter removes the doubt.
 */
let seq = 0;
const freshId = () => `c${Date.now().toString(36)}${(seq++).toString(36)}`;

function moveWithin(list: Conversation[], id: string, to: number) {
  const from = list.findIndex((c) => c.id === id);
  if (from < 0) return list;
  const pane = paneOf(list[from]);
  const slots = list.reduce<number[]>(
    (acc, c, i) => (paneOf(c) === pane ? [...acc, i] : acc),
    []
  );
  const target = slots[Math.min(to, slots.length - 1)];
  if (target === undefined || target === from) return list;
  const next = list.slice();
  const [moved] = next.splice(from, 1);
  next.splice(Math.min(target, next.length), 0, moved);
  return next;
}

/**
 * Conversations mode: frames, each able to hold several tabs.
 *
 * Two distinct gestures, and the distinction is everything: **splitting** opens
 * a frame beside — to see two threads at once; **adding a tab** files one more
 * thread in the same place — to have several without taking up the screen. The
 * two answer opposite needs.
 */
/**
 * La fiche d'une tâche, pour un onglet `task` — `null` si elle n'existe plus.
 *
 * **Rendue par l'atelier, pas d'ici.** Les gestes d'une tâche (lancer,
 * recadrer, retoucher, clore) vivent dans `Workspace`, qui tient les créneaux ;
 * les refaire ici donnerait deux façons de valider la même chose. `close`
 * ferme l'onglet.
 */
type RenderTask = (id: string, close: () => void) => ReactNode;

export default function Conversations({
  projectId,
  renderTask,
}: {
  projectId: string;
  renderTask?: RenderTask;
}) {
  const t = useT();
  // The stream is held between two dictations — that's what makes the second
  // one instant — but held forever, the OS microphone light stays on for a
  // surface you've left. The preview releases it on the way out
  // (`Preview.tsx`); this screen forgot to.
  useEffect(() => releaseMic, []);

  const [every, setList] = useState<Conversation[]>([]);
  // Les conversations d'étape d'un process ne sont pas des onglets : la vue de
  // leur tâche les montre. `setList`, lui, garde la liste entière.
  // Celles des agents autonomes se lisent depuis la barre de titre
  // (`CrewStatus`) : ici, seulement celle qu'on a demandé à voir, ou qui attend
  // une réponse.
  const crew = useCrew(projectId);
  const [summoned, setSummoned] = useState<ReadonlySet<string>>(new Set());
  const waiting = useMemo(
    () => new Set(crew.filter((c) => c.is === "waits").map((c) => c.id)),
    [crew]
  );
  const list = useMemo(
    () =>
      every.filter(
        (c) =>
          !isTalk(c.id) && (!isCrew(c.id) || summoned.has(c.id) || waiting.has(c.id))
      ),
    [every, summoned, waiting]
  );
  const unsummon = (ids: string[]) =>
    setSummoned((s) => new Set([...s].filter((id) => !ids.includes(id))));
  /** Fermer celle d'un agent qui n'attend rien : elle retourne en fond. */
  const background = (id: string) => isCrew(id) && !waiting.has(id);

  /**
   * En grille, la conversation ouverte par-dessus — `null` : on regarde les
   * tuiles. Les gestes qui « vont à » un onglet (une note, un fichier, une
   * tâche) l'ouvrent ici aussi : sans ça, ils changeraient l'onglet actif
   * d'une colonne que personne ne voit.
   */
  const view = useConvView();
  const [opened, setOpened] = useState<string | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const reveal = useCallback((id: string) => {
    if (viewRef.current === "grid") setOpened(id);
  }, []);
  const closeGrid = useCallback(() => {
    setOpened(null);
    setSummoned(new Set());
  }, []);

  /**
   * **En grille, un fichier se regarde et se referme** : ni tuile, ni ligne dans
   * le fichier des conversations. Ouvrir dix fichiers ne laisse rien derrière.
   *
   * Refermé, il reste monté un instant : l'éditeur enregistre au repos de la
   * frappe (`Pad`), et le démonter aussitôt perdrait les derniers mots.
   */
  const [peeks, setPeeks] = useState<Conversation[]>([]);
  const peekDoc = useCallback(
    (path: string, name: string) => {
      const was = peeks.find((p) => p.doc === path);
      const id = was?.id ?? freshId();
      if (!was) {
        setPeeks((l) => [
          ...l,
          { id, title: name, pane: id, pending: false, color: "", kind: "doc", doc: path, parent: "", keep: false },
        ]);
      }
      setOpened(id);
    },
    [peeks]
  );
  useEffect(() => {
    if (peeks.every((p) => p.id === opened)) return;
    const timer = setTimeout(
      () => setPeeks((l) => l.filter((p) => p.id === opened)),
      2000
    );
    return () => clearTimeout(timer);
  }, [peeks, opened]);

  /**
   * **Fermer un enchaînement arrête ce qu'il a envoyé**, et on le dit avant.
   *
   * Seulement s'il reste quelque chose en jeu : un onglet dont tout est fini se
   * ferme sans rien demander — c'est ce qu'on veut encourager.
   */
  const [showArchived, setShowArchived] = useState(false);
  const [closing, setClosing] = useState<{
    chains: string[];
    running: number;
    waiting: number;
    go: () => void;
  } | null>(null);
  const guard = (tabs: Conversation[], go: () => void) => {
    const chains = tabs.filter((c) => c.kind === "chain").map((c) => c.id);
    let running = 0;
    let waiting = 0;
    for (const id of chains) {
      const s = stakeOf(peekChain(), id);
      running += s.running;
      waiting += s.waiting;
    }
    const next = () => void checkGit(tabs, go);
    if (running + waiting === 0) return next();
    setClosing({ chains, running, waiting, go: next });
  };

  /**
   * **Fermer un fil dont le travail n'est pas parti, on le dit avant.**
   *
   * On a perdu du travail ainsi : un fil fermé, ses fichiers jamais commités
   * ou ses commits jamais poussés, et plus personne pour s'en souvenir. Ne
   * compte que ce que CE fil a écrit (`lib/threadGit`) — le reste du dépôt
   * appartient peut-être à un autre fil, et le signaler ici ferait crier au
   * loup à chaque fermeture.
   */
  const [gitClosing, setGitClosing] = useState<{
    items: { conv: Conversation; g: GitSummary }[];
    go: () => void;
    busy: boolean;
    error: string | null;
  } | null>(null);
  /** Les dépôts à pousser après un « Commiter et pousser », un écran à la fois. */
  const [pushQueue, setPushQueue] = useState<Repo[]>([]);

  const checkGit = async (tabs: Conversation[], go: () => void) => {
    const agents = tabs.filter(
      (c) => !c.pending && !["notes", "doc", "chain", "process", "task"].includes(c.kind)
    );
    const items: { conv: Conversation; g: GitSummary }[] = [];
    for (let i = 0; i < agents.length; i++) {
      const c = agents[i];
      // Une lecture neuve pour la première : c'est une décision, pas un
      // affichage — un état vieux d'une seconde peut être faux.
      const rows = await threadRows(projectId, written(c.id), i === 0).catch(
        () => []
      );
      const g = summarize(rows);
      if (g.dirty.length > 0 || g.commits > 0) items.push({ conv: c, g });
    }
    if (items.length === 0) return go();
    setGitClosing({ items, go, busy: false, error: null });
  };

  /**
   * Commite les fichiers de chaque fil (et seulement eux, sous son titre),
   * ferme, puis pousse **comme le projet le veut** : sans fenêtre s'il est
   * réglé pour partir seul (`pushAsk` = `auto`), sinon par l'écran de push
   * habituel, avec sa relecture si elle est active.
   */
  const commitAndPush = async () => {
    if (!gitClosing) return;
    const { items, go } = gitClosing;
    setGitClosing({ ...gitClosing, busy: true, error: null });
    const wanted = new Set<string>();
    try {
      for (const { conv, g } of items) {
        g.repos.forEach((r) => wanted.add(r));
        const byRepo = new Map<string, string[]>();
        for (const r of g.dirty) {
          byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r.rel]);
        }
        for (const [repo, paths] of byRepo) {
          await invoke<string>("git_commit", {
            projectId,
            repo,
            message: conv.title.trim() || t("closeGit.untitled"),
            paths,
          });
        }
      }
    } catch (e) {
      gitChanged(projectId);
      setGitClosing({ items, go, busy: false, error: String(e) });
      return;
    }
    gitChanged(projectId);
    setGitClosing(null);
    go();

    const settings = await invoke<Record<string, string>>("settings_read", {
      projectId,
    }).catch(() => ({}) as Record<string, string>);
    const repos = await invoke<Repo[]>("git_repos", { projectId }).catch(
      () => [] as Repo[]
    );
    const targets = repos.filter(
      (r) => wanted.has(r.path) && (r.ahead || r.unpublished)
    );
    if (settings.pushAsk === "auto") {
      for (const r of targets) {
        const p = await invoke<{ head: string }>("git_pending", {
          projectId,
          repo: r.path,
        }).catch(() => null);
        if (p) startPush(projectId, r.path, p.head, () => gitChanged(projectId));
      }
    } else {
      setPushQueue(targets);
    }
  };
  const [active, setActive] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("conv:active") ?? "{}");
    } catch {
      return {};
    }
  });

  /**
   * The weights of the frames **we set by hand**, in shares and not in pixels.
   *
   * A fixed width doesn't survive a window resize. A weight stays right at any
   * size — `flex-grow` does the arithmetic. A frame absent from this map weighs
   * 1: balance is the natural state.
   */
  const [weights, setWeights] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem("conv:weights") ?? "{}");
    } catch {
      return {};
    }
  });
  const drag = useRef<{
    a: string;
    b: string;
    x: number;
    fromA: number;
    fromB: number;
    scale: number;
  } | null>(null);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      // The sum of the two neighbours is **invariant**: what you take from one
      // goes to the other, and the rest of the row doesn't move a pixel.
      const total = d.fromA + d.fromB;
      const floor = 0.2;
      const a = Math.min(
        total - floor,
        Math.max(floor, d.fromA + (e.clientX - d.x) / d.scale)
      );
      setWeights((w) => ({ ...w, [d.a]: a, [d.b]: total - a }));
    };
    const up = () => {
      if (!drag.current) return;
      drag.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setWeights((w) => {
        localStorage.setItem("conv:weights", JSON.stringify(w));
        return w;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  /**
   * The tab is created **straight away** — it exists, it is selected, and the
   * choice is made inside its frame. Nothing is blocked while the session list
   * is read, which matters: it can take time.
   *
   * The waiting is written into the file, not only on screen: closing the
   * application before choosing must not turn the choice into a fresh session
   * decided for you.
   */
  const create = useCallback(
    (opts: {
      after?: string;
      pane?: string;
      ask?: boolean;
      /** Un nom donné d'avance, quand l'appelant en a un. */
      title?: string;
    }) => {
      const id = freshId();
      const fresh: Conversation = {
        id,
        title: opts.title ?? "Untitled",
        pane: opts.pane ?? id,
        pending: opts.ask ?? false,
        color: "",
        // Undetermined: it's the choice in the picker that fixes it.
        kind: "",
        doc: "",
        parent: "",
        keep: false,
      };
      // The tab appears at the moment of the click. We're the ones drawing its
      // identifier, so nothing hinges on the call returning: the file will only
      // confirm what is already on screen.
      setList((l) => {
        const at = opts.after ? l.findIndex((c) => c.id === opts.after) : -1;
        if (at < 0) return [...l, fresh];
        return [...l.slice(0, at + 1), fresh, ...l.slice(at + 1)];
      });
      setActive((a) => ({ ...a, [fresh.pane]: id }));
      void invoke("conversation_create", {
        projectId,
        id,
        title: fresh.title,
        after: opts.after ?? null,
        pane: opts.pane ?? null,
        pending: opts.ask ?? false,
      })
        .catch(() => {});
      return id;
    },
    [projectId]
  );

  /** The choice is made: we adopt the session, or we start over. */
  const choose = useCallback(
    async (
      id: string,
      resume?: PastSession,
      kind?: string,
      doc?: { path: string; name: string },
      dir?: string
    ) => {
      /**
       * Un document, choisi dans l'onglet où l'on se tient.
       *
       * **Jamais deux fois le même fichier**, et c'est plus qu'une question
       * d'encombrement depuis qu'un document s'écrit : deux onglets sur un même
       * fichier sont deux éditeurs qui s'écrasent l'un l'autre. Déjà ouvert, on
       * y va — l'onglet neuf reste neuf, il attend toujours qu'on lui dise quoi
       * porter, et ce qu'on voulait vraiment était de voir ce document.
       */
      if (kind === "doc" && doc) {
        const already = list.find((c) => c.kind === "doc" && c.doc === doc.path);
        if (already) {
          setActive((a) => ({ ...a, [paneOf(already)]: already.id }));
          reveal(already.id);
          return;
        }
        if (viewRef.current === "grid") {
          setList((l) => l.filter((c) => c.id !== id));
          void invoke("conversation_delete", { projectId, id }).catch(() => {});
          peekDoc(doc.path, doc.name);
          return;
        }
        setList((l) =>
          l.map((c) =>
            c.id === id
              ? { ...c, pending: false, kind, doc: doc.path, title: doc.name }
              : c
          )
        );
        void invoke("conversation_rename", { projectId, id, title: doc.name });
        void invoke("conversation_ready", {
          projectId,
          id,
          kind,
          doc: doc.path,
        }).catch(() => {});
        return;
      }

      // Un process passe deux fois : d'abord vide, pour choisir quoi lancer,
      // puis avec la tâche qu'il montrera désormais.
      if (kind === "process") {
        const title = doc?.name ?? translate("process.title");
        const run = doc?.path ?? "";
        setList((l) =>
          l.map((c) => (c.id === id ? { ...c, pending: false, kind, doc: run, title } : c))
        );
        void invoke("conversation_rename", { projectId, id, title });
        void invoke("conversation_ready", { projectId, id, kind, doc: run }).catch(() => {});
        return;
      }

      // Notes have neither a session to resume nor a title to guess: the tab's
      // name says what it carries, and it says it straight away. Un
      // enchaînement non plus.
      if (kind === "notes" || kind === "chain") {
        const title = kind === "notes" ? "Notes" : translate("chain.title");
        setList((l) =>
          l.map((c) => (c.id === id ? { ...c, pending: false, kind, title } : c))
        );
        void invoke("conversation_rename", { projectId, id, title });
        void invoke("conversation_ready", { projectId, id, kind }).catch(
          () => {}
        );
        return;
      }
      if (resume) {
        // Adoption comes before the first start, or the agent would open a fresh
        // session and we'd have resumed for nothing.
        await invoke("agent_adopt", {
          projectId,
          conversation: id,
          sessionId: resume.id,
          // Chez qui vit la session : Claude ou Codex.
          provider: (resume as { provider?: string }).provider ?? null,
        }).catch(() => {});

        // The end of the thread, read from the end of the file: we show what the
        // agent remembers instead of an empty frame.
        const tail = await invoke<Entry[]>("session_tail", {
          projectId,
          sessionId: resume.id,
          limit: 60,
        }).catch(() => [] as Entry[]);
        streamOf(id).seed(tail);
        const title = (resume.title || resume.preview).slice(0, 60);
        setList((l) => l.map((c) => (c.id === id ? { ...c, title } : c)));
        void invoke("conversation_rename", { projectId, id, title }).catch(
          () => {}
        );
      }
      // Le dossier avant le premier démarrage, comme l'adoption : l'agent naît
      // là où on le lance. Un dossier refusé laisse l'onglet en attente — le
      // sélecteur montre l'erreur, rien ne part à la racine en silence.
      if (dir) await invoke("agent_set_dir", { projectId, conversation: id, dir });
      // Lifting the wait is the gesture that starts the agent: it must show
      // straight away. Resuming a session keeps its reading time — we can't show
      // a thread we haven't read yet — but starting from scratch waits for
      // nothing at all.
      setList((l) => l.map((c) => (c.id === id ? { ...c, pending: false } : c)));
      void invoke("conversation_ready", { projectId, id }).catch(() => {});
    },
    [projectId, list, peekDoc]
  );

  // A mode that opens on emptiness asks for a gesture before it serves: there is
  // always at least one conversation.
  useEffect(() => {
    void invoke<Conversation[]>("conversations_list", { projectId })
      .then((l) => {
        if (l.length === 0) return create({});
        // Le lien parent/fork est dans le fichier ; la table qui sert à
        // remonter une fin de tour, elle, est en mémoire. On la rétablit ici,
        // sinon un fork rouvert travaillerait sans que son fil d'origine
        // l'apprenne jamais.
        for (const c of l) if (c.parent) linkFork(c.parent, c.id);
        setList(l);
      })
      .catch(() => {});
  }, [projectId, create]);

  /**
   * Un agent vient d'ouvrir une conversation à côté de la sienne.
   *
   * Rust a écrit l'onglet et détaché la session ; ce qui reste ne peut se faire
   * qu'ici : **démarrer le fil et lui envoyer son brief**. Le processus est né
   * d'une colonne, pas d'un fichier.
   *
   * On n'attend pas le démarrage pour afficher — `prompt` ouvre la session s'il
   * le faut. Ce qui compte, c'est que le repère apparaisse dans le fil parent
   * au moment où l'agent a demandé, pas trente secondes plus tard.
   */
  useEffect(
    () =>
      subscribe(
        listen<{
          projectId: string;
          parent: string;
          id: string;
          title: string;
          prompt: string;
          brief: string;
        }>("forks://spawned", (e) => {
          const f = e.payload;
          if (f.projectId !== projectId) return;

          void invoke<Conversation[]>("conversations_list", { projectId })
            .then(setList)
            .catch(() => {});

          spawnFork(f.parent, f.id, f.title);
          void briefFork(f.parent, f.id, projectId, f.prompt, f.brief);
        })
      ),
    [projectId]
  );

  /**
   * Un fil ouvert d'ailleurs — depuis le téléphone (`store/bridge.ts`). Le
   * fichier fait foi : on le relit, et l'onglet apparaît sans qu'on ait
   * cliqué nulle part.
   */
  useEffect(
    () =>
      subscribe(
        listen<{ projectId: string }>("conversations://changed", (e) => {
          if (e.payload.projectId !== projectId) return;
          void invoke<Conversation[]>("conversations_list", { projectId })
            .then(setList)
            .catch(() => {});
        })
      ),
    [projectId]
  );

  /**
   * Les commandes longues que l'agent lance, **dans le fil qui les a demandées**.
   *
   * Deux surfaces les montrent et elles ne disent pas la même chose : la barre
   * du bas montre *ce qui tourne maintenant*, le transcrit garde *à quel moment
   * on l'a lancé*. C'est la seconde qui manquait, et c'est celle qu'on relit.
   *
   * On écoute ici plutôt que dans la colonne : une commande peut se terminer
   * alors que son onglet n'est pas à l'écran, et un écouteur monté avec l'onglet
   * n'entendrait rien. Le magasin, lui, garde le fil même démonté.
   */
  useEffect(
    () =>
      subscribe(
        listen<{
          projectId: string;
          conversation: string;
          id: string;
          name: string;
        }>("runs://started", (e) => {
          const r = e.payload;
          // Sans conversation, c'est un lancement venu de l'interface : la
          // barre du bas le montre déjà, et il n'appartient à aucun fil.
          if (r.projectId !== projectId || !r.conversation) return;
          startRun(r.conversation, r.id, r.name);
        })
      ),
    [projectId]
  );

  useEffect(
    () =>
      subscribe(
        listen<{
          projectId: string;
          conversation: string;
          id: string;
          name: string;
          code: number | null;
          notify: boolean;
        }>("runs://ended", (e) => {
          const r = e.payload;
          if (r.projectId !== projectId || !r.conversation) return;
          endRun(r.conversation, r.id, r.code);

          // L'agent l'apprend **s'il est encore en train de travailler**, et
          // sinon pas du tout — la situation le lui dira au tour suivant. C'est
          // le seul endroit où l'on choisit de ne pas prévenir, et c'est
          // délibéré : réveiller quelqu'un pour lui dire qu'un build a fini,
          // c'est voler l'écran à celui qui lit.
          //
          // Faux quand l'appelant a attendu : il a déjà son verdict.
          if (!r.notify) return;
          const verdict =
            r.code === 0
              ? "a réussi (code 0)"
              : r.code === null
                ? "s'est arrêtée sans code — arrêtée à la main, sans doute"
                : `a ÉCHOUÉ (code ${r.code})`;
          void streamOf(r.conversation).notify(
            `[atelier] La commande « ${r.name} » ${verdict}. ` +
              `Sa sortie se lit avec service_logs et l'identifiant ${r.id}.`
          );
        })
      ),
    [projectId]
  );

  /**
   * Le verdict d'un déploiement surveillé.
   *
   * Le jumeau de `runs://ended`, et il obéit à la même règle : `notify` se
   * glisse dans le tour en cours et **ne réveille jamais** un agent au repos.
   * Un build qui finit pendant que tu lis n'a pas à voler l'écran — la
   * situation le dira au message suivant, gratuitement.
   *
   * La phrase est composée ici et pas côté Rust : c'est le seul endroit qui
   * connaisse déjà le vocabulaire de l'atelier, et le module de déploiement n'a
   * pas à savoir comment on parle à un agent.
   */
  useEffect(
    () =>
      subscribe(
        listen<{
          projectId: string;
          conversation: string;
          name: string;
          branch: string;
          deployment: string;
          outcome: string;
          url: string;
          detail: string;
        }>("deploys://ended", (e) => {
          const d = e.payload;
          if (d.projectId !== projectId || !d.conversation) return;

          const what = `Le déploiement de « ${d.branch} » sur « ${d.name} »`;
          const said = (() => {
            switch (d.outcome) {
              case "ready":
                return `${what} a RÉUSSI.${d.url ? ` Adresse : ${d.url}` : ""}`;
              case "error":
                return (
                  `${what} a ÉCHOUÉ.\n\nFin du journal de build :\n${d.detail}\n\n` +
                  `Le journal complet se lit avec deploy_log et l'identifiant ${d.deployment}.`
                );
              case "canceled":
                return `${what} a été ANNULÉ.`;
              // Les trois verdicts qui ne viennent pas du fournisseur. Ils
              // disent « je cesse de regarder », et pourquoi — un guetteur qui
              // s'arrête en silence est pire que pas de guetteur du tout.
              case "none":
                return `${what} : rien n'est parti depuis vingt minutes. La branche n'est peut-être pas connectée au fournisseur. J'arrête de surveiller.`;
              case "timeout":
                return `${what} tourne toujours au bout de trente minutes. J'arrête de surveiller — le panneau des déploiements garde la suite.`;
              default:
                return `${what} : je n'ai pas pu le lire — ${d.detail || "le fournisseur n'a pas répondu"}. J'arrête de surveiller.`;
            }
          })();

          void streamOf(d.conversation).notify(`[atelier] ${said}`);
        })
      ),
    [projectId]
  );

  useEffect(() => {
    localStorage.setItem("conv:active", JSON.stringify(active));
  }, [active]);

  /** The frames, in the file's order. */
  /**
   * « Ouvre cette conversation », dit depuis une note.
   *
   * Activée **dans son propre volet** : elle est déjà quelque part, et la
   * déplacer pour la montrer casserait la disposition qu'on a choisie.
   */
  useOpenConversation(
    useCallback(
      (id: string) => {
        // Une conversation d'étape s'ouvre dans la vue de sa tâche.
        const run = isTalk(id) ? runOfTalk(projectId, id) : undefined;
        const found = (isCrew(id) ? every : list).find((c) =>
          run ? c.kind === "process" && c.doc === run : c.id === id
        );
        if (found) {
          if (isCrew(id)) setSummoned((s) => new Set(s).add(id));
          setActive((a) => ({ ...a, [paneOf(found)]: found.id }));
          reveal(found.id);
        }
      },
      [projectId, every, list, reveal]
    )
  );

  /**
   * « Ouvre ce fichier », dit depuis un chemin cliqué dans un fil.
   *
   * **Déjà ouvert : on y va, on ne le rouvre pas.** Le chemin est l'identité du
   * document, donc le même fichier cliqué depuis trois conversations doit
   * mener au même onglet — sinon la rangée se remplit de doublons qu'on referme
   * un par un. C'est aussi ce qui rend la comparaison possible : le chemin rendu
   * par Rust est normalisé, donc `./docs/x.md` et le chemin absolu retombent sur
   * le même onglet.
   *
   * Sinon il s'ouvre **à côté de celui qu'on lisait**, dans son cadre. On vient
   * de cliquer dans une conversation : la spec doit apparaître là où on regarde,
   * pas dans un cadre à l'autre bout de l'écran.
   */
  useOpenDoc(
    useCallback(
      (path: string) => {
        void invoke<{ path: string; name: string }>("document_read", {
          projectId,
          path,
        })
          .then((doc) => {
            const already = list.find(
              (c) => c.kind === "doc" && c.doc === doc.path
            );
            if (already) {
              setActive((a) => ({ ...a, [paneOf(already)]: already.id }));
              reveal(already.id);
              return;
            }
            if (viewRef.current === "grid") return peekDoc(doc.path, doc.name);
            const here = list.find((c) => c.id === active[paneOf(c)]);
            const id = freshId();
            const fresh: Conversation = {
              id,
              title: doc.name,
              pane: here ? paneOf(here) : id,
              pending: false,
              color: "",
              kind: "doc",
              doc: doc.path,
              parent: "",
              keep: false,
            };
            setList((l) => [...l, fresh]);
            setActive((a) => ({ ...a, [fresh.pane]: id }));
            reveal(id);
            void invoke("conversation_create", {
              projectId,
              id,
              title: fresh.title,
              after: here?.id ?? null,
              pane: fresh.pane,
              pending: false,
            })
              .then(() =>
                invoke("conversation_ready", {
                  projectId,
                  id,
                  kind: "doc",
                  doc: doc.path,
                })
              )
              .catch(() => {});
          })
          // Le fichier n'existe pas, il est binaire, il est hors du projet : on
          // n'ouvre pas un cadre pour l'annoncer. Un chemin qu'un agent a cité
          // de travers ne mérite pas un onglet — et §7, rien ne s'ouvre tout
          // seul, surtout pas pour dire non.
          .catch(() => {});
      },
      [projectId, list, active, reveal, peekDoc]
    )
  );

  /* Une tâche passée en onglet. Comme un document : jamais deux fois — déjà
     ouverte, on y va. Posée à côté de l'onglet qu'on regarde. */
  useOpenTaskTab(
    useCallback(
      (task: string, title: string, kind: "task" | "process") => {
        const already = list.find((c) => c.kind === kind && c.doc === task);
        if (already) {
          setActive((a) => ({ ...a, [paneOf(already)]: already.id }));
          reveal(already.id);
          return;
        }
        const here = list.find((c) => c.id === active[paneOf(c)]);
        const id = freshId();
        const fresh: Conversation = {
          id,
          title,
          pane: here ? paneOf(here) : id,
          pending: false,
          color: "",
          kind,
          doc: task,
          parent: "",
          keep: false,
        };
        setList((l) => [...l, fresh]);
        setActive((a) => ({ ...a, [fresh.pane]: id }));
        reveal(id);
        void invoke("conversation_create", {
          projectId,
          id,
          title,
          after: here?.id ?? null,
          pane: fresh.pane,
          pending: false,
        })
          .then(() =>
            invoke("conversation_ready", { projectId, id, kind, doc: task })
          )
          .catch(() => {});
      },
      [projectId, list, active, reveal]
    )
  );

  /**
   * Le seuil du glisser, **au-dessus du retour anticipé**.
   *
   * `useSensors` est un hook. Posé plus bas, il n'était pas appelé au premier
   * rendu d'un projet sans conversation, puis l'était au suivant — et React
   * refuse de continuer. Tous les hooks avant la première sortie, sans
   * exception.
   */
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  );

  /**
   * Les cadres, tels qu'ils se lisent : par ordre d'apparition dans la liste.
   *
   * Remonté au-dessus du glisser parce que celui-ci en dépend maintenant : un
   * interstice se désigne par un **rang de colonne**, et seul ce découpage sait
   * quelle conversation se trouve à ce rang-là.
   */
  const panes = useMemo(() => {
    const out: { id: string; tabs: Conversation[] }[] = [];
    for (const c of list) {
      const key = paneOf(c);
      const found = out.find((p) => p.id === key);
      if (found) found.tabs.push(c);
      else out.push({ id: key, tabs: [c] });
    }
    return out;
  }, [list]);

  /**
   * Un onglet passe d'un cadre à l'autre.
   *
   * **Un seul contexte de glisser, au-dessus des trois.** Chaque rangée avait
   * le sien, borné à elle par `restrictToParentElement` : l'onglet ne pouvait
   * littéralement pas sortir de sa ligne.
   *
   * On lâche **sur un onglet**, et c'est lui qui désigne le cadre d'arrivée :
   * le nom d'un cadre est l'identifiant de la conversation qui l'a fondé, un
   * détail de rangement dont la souris n'a pas à connaître l'existence. Ou bien
   * **entre deux cadres**, et c'est une colonne qui s'ouvre là — voir `detach`.
   *
   * Relâcher dans le vide ne fait rien : un glisser abandonné doit ressembler à
   * un glisser abandonné.
   */
  /**
   * L'onglet qu'on tient, le temps du geste.
   *
   * Gardé ici et pas dans la rangée : le calque est dessiné **au-dessus des
   * trois cadres**, comme le contexte de glisser, sinon il serait à nouveau
   * découpé par celui d'où l'onglet part. Et c'est lui qui fait exister les
   * interstices : ils n'ont de sens que pendant le geste.
   */
  const [carried, setCarried] = useState<Conversation | null>(null);

  /**
   * Lâché dans un interstice : l'onglet ouvre une colonne à ce rang.
   *
   * `at` est un rang de colonne, de zéro — tout à gauche — à `panes.length`,
   * tout à droite. Le disque, lui, ne compte pas : on lui donne l'onglet qui
   * doit rester à droite, parce qu'un rang cesse d'être vrai dès que la liste
   * bouge, alors qu'un identifiant reste un identifiant.
   *
   * **Un cadre solitaire lâché contre lui-même ne va nulle part**, et c'est la
   * seule garde nécessaire : pour tout le reste, l'onglet sort bien de quelque
   * part. Sans elle, on écrirait sur le disque pour reconstruire exactement ce
   * qui existait déjà.
   *
   * Le reste tombe juste tout seul, et c'est ce qui rend le geste utile
   * au-delà de ce qu'on lui demandait : un cadre solitaire tiré vers un autre
   * interstice change simplement de rang. Réordonner les colonnes n'était
   * possible par aucun autre moyen.
   */
  const detach = (from: Conversation, at: number) => {
    const mine = panes.findIndex((p) => p.tabs.some((c) => c.id === from.id));
    if (mine < 0) return;
    if (panes[mine].tabs.length === 1 && (at === mine || at === mine + 1)) return;

    // Le premier onglet du cadre visé qui ne soit pas celui qu'on porte : lâché
    // juste à gauche de son propre cadre, il se désignerait lui-même comme
    // point de repère et se poserait avant sa propre place.
    const before = panes[at]?.tabs.find((c) => c.id !== from.id)?.id ?? "";

    /**
     * Le fondateur s'en va : ceux qui restent portent son identifiant comme nom
     * de cadre, et c'est ce nom-là que le détaché reprend. Sans renommage, les
     * deux se regrouperaient aussitôt — la colonne qu'on vient d'ouvrir serait
     * avalée par celle qu'on quitte. Le cadre d'origine prend donc le nom du
     * premier onglet qui y reste.
     */
    const key = paneOf(from);
    const heir =
      key === from.id
        ? list.find((c) => c.id !== from.id && paneOf(c) === key)?.id
        : undefined;

    // L'écran d'abord, le disque ensuite — et le disque refait exactement ceci.
    setList((l) => {
      let rest = l.filter((c) => c.id !== from.id);
      if (heir)
        rest = rest.map((c) => (paneOf(c) === key ? { ...c, pane: heir } : c));
      const cut = before ? rest.findIndex((c) => c.id === before) : -1;
      const to = cut < 0 ? rest.length : cut;
      return [...rest.slice(0, to), { ...from, pane: from.id }, ...rest.slice(to)];
    });
    setActive((a) => ({ ...a, [from.id]: from.id }));

    // La largeur suit le renommage. Elle est rangée sous le nom du cadre : sans
    // ça, une colonne qu'on élargit à la main reprend sa part par défaut le jour
    // où l'on en détache le fondateur, et rien à l'écran n'explique le saut.
    if (heir)
      setWeights((w) => {
        if (w[key] === undefined) return w;
        const next = { ...w, [heir]: w[key] };
        delete next[key];
        localStorage.setItem("conv:weights", JSON.stringify(next));
        return next;
      });
    void invoke("conversation_detach", {
      projectId,
      id: from.id,
      before,
      // Un rangement refusé par le disque laisserait l'écran en avance sur le
      // fichier : on ne devine pas, on relit.
    }).catch(() =>
      void invoke<Conversation[]>("conversations_list", { projectId })
        .then(setList)
        .catch(() => {})
    );
  };

  const onDragEnd = (e: DragEndEvent) => {
    setCarried(null);
    const from = list.find((c) => c.id === String(e.active.id));
    if (!from) return;

    const over = String(e.over?.id ?? "");
    if (over.startsWith(GAP)) return detach(from, Number(over.slice(GAP.length)));

    const onto = list.find((c) => c.id === over);
    if (!onto || from.id === onto.id) return;

    const target = paneOf(onto);
    const tabs = list.filter((c) => paneOf(c) === target);
    const to = tabs.findIndex((c) => c.id === onto.id);

    // Même cadre : c'est un réordonnancement, et la règle existe déjà.
    if (paneOf(from) === target) {
      setList((l) => moveWithin(l, from.id, to));
      void invoke("conversation_move", { projectId, id: from.id, to }).catch(
        () => {}
      );
      return;
    }

    // L'écran d'abord, le disque ensuite — comme partout ici.
    setList((l) => {
      const rest = l.filter((c) => c.id !== from.id);
      const at = rest.findIndex((c) => c.id === onto.id);
      // `pane` reçoit la clé du cadre, celle que `paneOf` rend : un onglet
      // déplacé vers un cadre solitaire porte l'identifiant de son fondateur,
      // pas la chaîne vide qui voudrait dire « je suis seul ».
      const moved = { ...from, pane: target };
      return [...rest.slice(0, at), moved, ...rest.slice(at)];
    });
    setActive((a) => ({ ...a, [target]: from.id }));
    void invoke("conversation_regroup", {
      projectId,
      id: from.id,
      beside: onto.id,
      to,
      // Un rangement refusé par le disque laisserait l'écran en avance sur le
      // fichier : on ne devine pas, on relit.
    }).catch(() =>
      void invoke<Conversation[]>("conversations_list", { projectId })
        .then(setList)
        .catch(() => {})
    );
  };

  /**
   * Les fils qui ont refroidi, pour les onglets qui les portent.
   *
   * L'heure de cache est la seule chose qu'un onglet ne peut pas dire de
   * lui-même : le titre est dans le fichier, la couleur aussi, mais la
   * température n'existe que dans le flux. Or c'est elle qui décide du prix du
   * prochain message, et sans repère on rouvre celui d'hier sans savoir qu'il
   * coûtera vingt fois celui d'à côté.
   *
   * Un onglet de notes ou un onglet en attente n'a pas de fil : il n'a pas
   * d'horodatage non plus, donc il ne ressort jamais d'ici. Rien à filtrer.
   */
  const gitClosingModal = gitClosing && (
    <Modal
      title={
        gitClosing.items.length === 1
          ? t("closeGit.title", {
              title: gitClosing.items[0].conv.title.trim() || t("closeGit.untitled"),
            })
          : t("closeGit.several", { count: gitClosing.items.length })
      }
      onClose={() => !gitClosing.busy && setGitClosing(null)}
    >
      {gitClosing.items.map(({ conv, g }) => (
        <div key={conv.id} {...cn("closeHint")}>
          {gitClosing.items.length > 1 ? (
            <strong>{conv.title.trim() || t("closeGit.untitled")}</strong>
          ) : (
            t("closeGit.intro")
          )}
          <ul {...cn("closeList")}>
            {g.dirty.length > 0 && (
              <li>{t("closeGit.dirty", { count: g.dirty.length })}</li>
            )}
            {g.commits > 0 && (
              <li>{t("closeGit.unpushed", { count: g.commits })}</li>
            )}
          </ul>
        </div>
      ))}
      <p {...cn("closeHint")}>{t("closeGit.hint")}</p>
      {gitClosing.error && (
        <p {...cn("closeError")}>
          {t("closeGit.failed", { error: gitClosing.error })}
        </p>
      )}
      <div {...cn("closeActions")}>
        <button
          {...cn(":btn", ":primary")}
          data-autofocus
          disabled={gitClosing.busy}
          onClick={() => void commitAndPush()}
        >
          {gitClosing.busy ? t("closeGit.working") : t("closeGit.commitPush")}
        </button>
        <button
          {...cn(":btn")}
          disabled={gitClosing.busy}
          onClick={() => {
            const { go } = gitClosing;
            setGitClosing(null);
            go();
          }}
        >
          {t("closeGit.closeAnyway")}
        </button>
        <button
          {...cn(":btn", ":ghost")}
          disabled={gitClosing.busy}
          onClick={() => setGitClosing(null)}
        >
          {t("closeGit.cancel")}
        </button>
      </div>
    </Modal>
  );

  const pushModal = pushQueue.length > 0 && (
    <PushConfirm
      key={pushQueue[0].path}
      repo={pushQueue[0]}
      projectId={projectId}
      onClose={() => setPushQueue((q) => q.slice(1))}
      onPushed={() => gitChanged(projectId)}
    />
  );

  const cold = useCold(list.map((c) => c.id));
  const stale = useStale(list.map((c) => c.id));
  const attention = useAttention();

  // Fermer un enchaînement qui tourne : demandé avant, en colonnes comme en
  // grille.
  const closingModal = closing && (
        <Modal
          title={t("chain.closeTitle")}
          subtitle={t("chain.stake", {
            running: String(closing.running),
            waiting: String(closing.waiting),
          })}
          onClose={() => setClosing(null)}
        >
          <p {...cn("closeHint")}>{t("chain.closeHint")}</p>
          <div {...cn("closeActions")}>
            <button
              {...cn(":btn", ":primary")}
              data-autofocus
              onClick={() => setClosing(null)}
            >
              {t("chain.keepOpen")}
            </button>
            <button
              {...cn(":btn")}
              onClick={() => {
                const { chains, go } = closing;
                setClosing(null);
                void (async () => {
                  for (const id of chains) await chainAct?.halt(id);
                  go();
                })();
              }}
            >
              {t("chain.stopAndClose")}
            </button>
          </div>
        </Modal>
      );

  const alerts = (
    <RunAlerts
      projectId={projectId}
      tabbed={list.filter((c) => c.kind === "process").map((c) => c.doc)}
      visible={view === "process"}
    />
  );

  /* La grille : les mêmes fils, montés de la même façon, posés dans une
     modale plutôt que dans des cadres. Avant le retour « rien d'ouvert » : la
     grille vide a déjà sa tuile pour commencer. */
  if (view === "grid") {
    const rename = (id: string, title: string) => {
      setList((l) =>
        l.map((c) => (c.id === id ? { ...c, title: title.trim() } : c))
      );
      void invoke("conversation_rename", { projectId, id, title }).catch(
        () => {}
      );
    };
    const drop = (id: string) => {
      setList((l) => l.filter((c) => c.id !== id));
      setOpened((o) => (o === id ? null : o));
      void streamOf(id).stop();
      void invoke("conversation_delete", { projectId, id }).catch(() => {});
    };
    // « Tout archiver » de la section « Plus d'un jour » : la grille ne passe
    // que des fils calmes ; on revérifie quand même qu'aucun ne travaille.
    const archiveMany = (ids: string[]) => {
      const gone = new Set(ids.filter((id) => !isBusy(id)));
      if (gone.size === 0) return;
      setList((l) => l.filter((c) => !gone.has(c.id)));
      setOpened((o) => (o && gone.has(o) ? null : o));
      for (const id of gone) {
        void streamOf(id).stop();
        void invoke("conversation_archive", { projectId, id }).catch(() => {});
      }
    };
    const mounted = [...list, ...peeks];
    const sheet = mounted.find((c) => c.id === opened) ?? null;
    return (
      <>
        {alerts}
        <ConvGrid
          projectId={projectId}
          // Un document gardé en onglet reste dans les colonnes.
          tiles={list.filter((c) => c.kind !== "doc" && !background(c.id))}
          sheet={sheet}
          attention={attention}
          cold={cold}
          stale={stale}
          hexOf={hexOf}
          onOpen={setOpened}
          onArchive={archiveMany}
          onClose={closeGrid}
          onCreate={() => setOpened(create({ ask: true }))}
          onRemove={(id) =>
            guard(
              list.filter((c) => c.id === id),
              () => drop(id)
            )
          }
          threads={mounted.map((c) => (
            <Thread
              key={c.id}
              projectId={projectId}
              conv={c}
              visible={c === sheet}
              pending={c.pending}
              onRename={(title) => rename(c.id, title)}
              onChoose={(resume, kind, doc, dir) =>
                choose(c.id, resume, kind, doc, dir)
              }
              renderTask={renderTask}
              onDrop={() => drop(c.id)}
            />
          ))}
        />
        {closingModal}
        {gitClosingModal}
        {pushModal}
      </>
    );
  }

  // Les chantiers et les process se posent par-dessus les colonnes, qui restent
  // montées : un agent au travail, une file, un brouillon n'ont pas à souffrir
  // d'un regard porté ailleurs.
  const working = view === "work" || view === "process";
  const work = view === "process" ? (
    <Board
      projectId={projectId}
      onRun={(run) => {
        leaveWork();
        openTaskTab(run.id, run.title, "process");
      }}
    />
  ) : view === "work" && (
    <Chantiers
      projectId={projectId}
      renderTalk={(id, title) => (
        <Thread
          key={id}
          projectId={projectId}
          conv={{ id, title, pane: id, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }}
          visible
          pending={false}
          embedded
          onRename={() => {}}
          onChoose={async () => {}}
          onDrop={() => {}}
        />
      )}
    />
  );

  // Closing the last tab closes the frame — a frame exists only through its
  // tabs. When none are left, the screen has nothing to show: it offers to start
  // again rather than stay black.
  if (panes.length === 0) {
    if (work) return <>{alerts}{work}</>;
    return (
      <div {...cn("Conversations", { empty: true })}>
        {alerts}
        <button {...cn("startOver")} onClick={() => void create({ ask: true })}>
          <Plus size={15} strokeWidth={1.75} />
          {t("conversation.fresh")}
        </button>
      </div>
    );
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collide}
      // Horizontal seulement : les rangées sont à la même hauteur. Mais **pas**
      // `restrictToParentElement` — c'est lui qui enfermait l'onglet.
      modifiers={[restrictToHorizontalAxis]}
      onDragStart={(e) =>
        setCarried(list.find((c) => c.id === String(e.active.id)) ?? null)
      }
      // Échap pendant le geste : le calque doit partir aussi, sinon il reste un
      // onglet fantôme accroché au curseur.
      onDragCancel={() => setCarried(null)}
      onDragEnd={onDragEnd}
    >
    {alerts}
    {work}
    <div {...cn("Conversations", { away: working })}>
      {/* Le bord gauche du plateau : une colonne peut s'ouvrir avant tout le
          reste, et rien d'autre ne le permet. */}
      <Gap at={0} live={!!carried} edge />

      {panes.map((pane, i) => {
        const current =
          pane.tabs.find((t) => t.id === active[pane.id]) ?? pane.tabs[0];

        // All these gestures follow the same rule: **the screen changes first,
        // the disk follows.** None of them can fail in a way that concerns us —
        // you rename, you colour, you close; there is no possible refusal at the
        // far end, only a file write. Waiting for that write to show the result
        // is offering a hesitation in exchange for nothing.
        const rename = (id: string, title: string) => {
          const clean = title.trim();
          setList((l) => l.map((c) => (c.id === id ? { ...c, title: clean } : c)));
          void invoke("conversation_rename", { projectId, id, title }).catch(
            () => {}
          );
        };

        const recolor = (id: string, color: string) => {
          const clean = color.trim();
          setList((l) => l.map((c) => (c.id === id ? { ...c, color: clean } : c)));
          void invoke("conversation_color", { projectId, id, color }).catch(
            () => {}
          );
        };

        const reorder = (id: string, to: number) => {
          setList((l) => moveWithin(l, id, to));
          void invoke("conversation_move", { projectId, id, to }).catch(() => {});
        };

        const closePane = (all: Conversation[]) => {
          unsummon(all.map((c) => c.id));
          const tabs = all.filter((c) => !background(c.id));
          if (tabs.length > 0) guard(tabs, () => dropPane(tabs));
        };
        const dropPane = (tabs: Conversation[]) => {
          const ids = new Set(tabs.map((t) => t.id));
          setList((l) => l.filter((c) => !ids.has(c.id)));
          for (const t of tabs) {
            void streamOf(t.id).stop();
            void invoke("conversation_delete", { projectId, id: t.id }).catch(
              () => {}
            );
          }
        };

        const remove = (id: string) =>
          background(id) ? unsummon([id]) : guard(
            list.filter((c) => c.id === id),
            () => drop(id)
          );
        // **Ranger sans rien perdre** : l'onglet part, la conversation reste,
        // cherchable et désarchivable (`ArchivedConversations`). Pas pendant
        // qu'elle travaille ou attend une réponse.
        const archive = (id: string) => {
          if (isBusy(id)) {
            window.alert(t("conversation.archiveBusy"));
            return;
          }
          setList((l) => l.filter((c) => c.id !== id));
          void streamOf(id).stop();
          void invoke("conversation_archive", { projectId, id }).catch(() => {});
        };
        const drop = (id: string) => {
          setList((l) => l.filter((c) => c.id !== id));
          // The process has no reason to exist any more, and there's
          // nothing to lose in it.
          void streamOf(id).stop();
          void invoke("conversation_delete", { projectId, id }).catch(() => {});
        };

        return (
          <div
            key={pane.id}
            {...cn("slot")}
            style={{ flexGrow: weights[pane.id] ?? 1 }}
          >
            <section {...cn("pane")}>
              <TabStrip
                // Le contexte de glisser est au-dessus : c'est ce qui permet à
                // un onglet de changer de cadre.
                shared
                items={pane.tabs.map((t) => ({
                  id: t.id,
                  label: t.title || "Untitled",
                  title: t.title || "Untitled",
                  lead: leadOf(t, (color) => void recolor(t.id, color)),
                  cold: cold.has(t.id),
                  attention: attention[t.id],
                }))}
                active={current.id}
                closable={list.length > 1}
                onSelect={(id) => setActive((a) => ({ ...a, [pane.id]: id }))}
                onClose={(id) => void remove(id)}
                menuOf={(id) =>
                  list.find((c) => c.id === id)?.kind
                    ? []
                    : [{ label: t("conversation.archive"), onSelect: () => archive(id) }]
                }
                onReorder={(id, to) => void reorder(id, to)}
                // A conversation has only one name, the file's: here there is no
                // distinction between the tab and the place, since a thread is
                // only open once.
                onRename={(id, title) => rename(id, title)}
                onCreate={() =>
                  void create({ after: current.id, pane: pane.id, ask: true })
                }
                className={styles.paneTabs}
              >
                <button
                  {...cn(":icon")}
                  title={t("conversation.newTab")}
                  onClick={() =>
                    void create({ after: current.id, pane: pane.id, ask: true })
                  }
                >
                  <Plus size={13} strokeWidth={1.75} />
                </button>
                <button
                  {...cn(":icon")}
                  title={t("conversation.split")}
                  onClick={() =>
                    void create({
                      after: pane.tabs[pane.tabs.length - 1].id,
                      ask: true,
                    })
                  }
                >
                  <Columns2 size={13} strokeWidth={1.75} />
                </button>
                {i === 0 && (
                  <button
                    {...cn(":icon")}
                    title={t("conversation.archived")}
                    onClick={() => setShowArchived(true)}
                  >
                    <Archive size={13} strokeWidth={1.75} />
                  </button>
                )}
                {/* Closing the frame means closing its tabs. Without this button,
                    a frame of six conversations closes six times. */}
                <button
                  {...cn(":icon")}
                  title={t("conversation.closeFrame")}
                  onClick={() => void closePane(pane.tabs)}
                >
                  <X size={13} strokeWidth={1.75} />
                </button>
              </TabStrip>

              {/* All the threads stay mounted: you come back to a tab and the
                  draft, the scroll position and the agent are intact. */}
              {pane.tabs.map((t) => (
                <Thread
                  key={t.id}
                  projectId={projectId}
                  conv={t}
                  visible={t.id === current.id && !working}
                  pending={t.pending}
                  onRename={(title) => void rename(t.id, title)}
                  onChoose={(resume, kind, doc, dir) =>
                    choose(t.id, resume, kind, doc, dir)
                  }
                  renderTask={renderTask}
                  onDrop={() => drop(t.id)}
                />
              ))}
            </section>

            {i < panes.length - 1 && (
              <div
                {...cn("grip")}
                role="separator"
                aria-orientation="vertical"
                onPointerDown={(e) => {
                  e.preventDefault();
                  const slot = e.currentTarget.parentElement;
                  const fromA = weights[pane.id] ?? 1;
                  const px = slot?.getBoundingClientRect().width ?? 1;
                  drag.current = {
                    a: pane.id,
                    b: panes[i + 1].id,
                    x: e.clientX,
                    fromA,
                    fromB: weights[panes[i + 1].id] ?? 1,
                    scale: Math.max(1, px / fromA),
                  };
                  document.body.style.cursor = "col-resize";
                  document.body.style.userSelect = "none";
                }}
                onDoubleClick={() =>
                  setWeights((w) => {
                    const total = (w[pane.id] ?? 1) + (w[panes[i + 1].id] ?? 1);
                    const next = {
                      ...w,
                      [pane.id]: total / 2,
                      [panes[i + 1].id]: total / 2,
                    };
                    localStorage.setItem("conv:weights", JSON.stringify(next));
                    return next;
                  })
                }
              >
                {/* La poignée **est** l'interstice : elle occupe déjà l'espace
                    entre deux cadres, et c'est là qu'on vise. */}
                <Gap at={i + 1} live={!!carried} />
              </div>
            )}
          </div>
        );
      })}

      {/* Et le bord droit, qui est le rang après le dernier cadre. */}
      <Gap at={panes.length} live={!!carried} edge />
    </div>

      {closingModal}
        {gitClosingModal}
        {pushModal}
      {showArchived && (
        <ArchivedConversations projectId={projectId} onClose={() => setShowArchived(false)} />
      )}

      {/* Ce qu'on porte, dessiné hors de tout découpage. */}
      <DragOverlay dropAnimation={null}>
        {carried && (
          <TabGhost
            item={{
              id: carried.id,
              label: carried.title || "Untitled",
              lead: leadOf(carried, () => {}),
              cold: cold.has(carried.id),
            }}
          />
        )}
      </DragOverlay>
    </DndContext>
  );
}
