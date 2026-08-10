import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Crosshair,
  FastForward,
  MessageSquare,
  PanelsTopLeft,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { ipc } from "../ipc";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { subscribe } from "../lib/subscribe";
import { MAIN } from "../acp";
import { streamOf, useAcpTurn, written } from "../store/acpStream";
import CommitConfirm, { type Repo } from "../components/CommitConfirm";
import Deploys from "../components/Deploys";
import Git from "../components/Git";
import {
  parseTaskResult,
  queueKey,
  taskPrompt,
  tasks as api,
  taskThread,
  type Task,
} from "../tasks";
import { framePrompt, parseFraming } from "../lib/framing";
import type { Project } from "../types";
import Conversation from "./Conversation";
import Conversations from "./Conversations";
import Captures from "../components/Captures";
import Modal from "../components/Modal";
import NotesDock from "../components/NotesDock";
import Quota from "../components/Quota";
import Services from "../components/Services";
import Threads from "../components/Threads";
import Subjects from "../components/Subjects";
import { useAutoCompact } from "../store/compact";
import SplitPane from "../components/SplitPane";
import TaskCard from "../components/TaskCard";
import BottomBar from "../components/BottomBar";
import TaskDetail from "../components/TaskDetail";
import { useOpenTask } from "../store/openTask";
import { bottom } from "../store/bottom";
import TaskList from "../components/TaskList";
import styles from "./Workspace.module.scss";

const cn = getClassName(styles);

/**
 * Combien de tâches à la fois.
 *
 * **Deux, en dur.** Un réglage demanderait à l'humain de choisir un nombre que
 * personne ne sait choisir avant d'avoir essayé, et le premier essai est
 * précisément ce qu'on est en train de faire. Deux suffit à faire apparaître
 * tout ce qui suppose « une seule » — l'attribution des fichiers, les
 * vérifications partagées, les ressources en un exemplaire — sans transformer
 * l'atelier en salle des machines.
 *
 * Ce n'est pas la machine qui borne : un agent tient dans 400 Mo. C'est la
 * relecture. Cinq tâches finies ensemble, ce sont cinq relectures en file, et
 * le goulot se déplace sur l'humain sans que rien ne l'annonce.
 *
 * **Un jumeau dans `src-tauri/src/mcp.rs`**, qui doit dire le même nombre :
 * `task_start` refuse avant d'attendre, et il lui faut donc le connaître.
 */
const SLOTS = 2;

/**
 * Une place occupée : la tâche, et à quel titre.
 *
 * Cadrer et exécuter tiennent le même créneau — un agent est un agent — mais ne
 * se terminent pas pareil, d'où le mode. C'était deux variables (`running` et
 * `framing`) qui se lisaient partout ensemble : partout où on comptait les
 * places, il fallait penser aux deux, et un seul oubli rouvrait la porte.
 */
type Slot = { id: string; mode: "frame" | "run" };

/**
 * Ce qu'on retient d'une exécution, le temps qu'elle dure.
 *
 * Par tâche, et c'est tout l'enjeu : une photo de l'arbre pour toute la fenêtre
 * ne veut plus rien dire dès que deux tâches partent à des instants différents.
 */
type Run = {
  /**
   * Ce qui était déjà sale au lancement de celle-ci.
   *
   * **Un veto, pas une définition.** Ce qui appartient à la tâche se lit dans
   * ses écritures (`commitTask`) ; cette photo ne sert qu'à protéger ce qui
   * traînait déjà — le travail en cours d'un autre agent, une expérience
   * laissée de côté — du `git add -A` qu'on s'interdit ici.
   */
  before: Set<string>;
  /**
   * Personne d'autre n'a tourné pendant celle-ci, du début à la fin.
   *
   * Ça ne se reprend pas : dès qu'une seconde tâche démarre, plus aucune des
   * deux n'est seule, même si l'autre finit avant. Ce qui apparaît sans passer
   * par un outil d'édition n'est attribuable qu'à une tâche seule.
   */
  alone: boolean;
};

/**
 * Un guetteur, un fil.
 *
 * **Pourquoi un composant plutôt qu'une boucle.** Surveiller un fil, c'est
 * `useAcpTurn`, et un crochet ne se met pas dans une boucle : React exige le
 * même nombre d'appels, dans le même ordre, à chaque rendu — un tableau de
 * tâches qui grandit ferait varier ce nombre, et l'écran serait remplacé par
 * une trace. Ce qu'on ne peut pas faire **dans** un composant, on le fait
 * **avec** des composants : un par tâche, un crochet chacun, la règle est
 * tenue, et le nombre d'instances, lui, peut bouger autant qu'il veut.
 *
 * Il n'affiche rien, et surtout **il ne retient rien** — pas même les tours
 * déjà rangés. Il meurt avec la tâche et renaîtrait sans mémoire, juste à temps
 * pour prendre un vieux numéro de tour pour un neuf et refermer une tâche sur
 * le compte rendu d'avant. Le registre vit chez celui qui reste.
 */
function Watch({
  thread,
  onEnd,
  onDied,
  onWaiting,
}: {
  thread: string;
  onEnd: (thread: string, seq: number, text: string) => void;
  onDied: (thread: string) => void;
  onWaiting: (thread: string, waiting: boolean) => void;
}) {
  // Le tour, et rien de ce qui s'y dit : l'atelier attend une fin de tour, il
  // n'affiche pas le transcrit. S'abonner à celui-ci redessinerait tout le
  // tableau des tâches à chaque jeton produit.
  const s = useAcpTurn(thread);
  // Les rappels changent d'identité à chaque rendu du parent ; en dépendance,
  // ils rejoueraient l'effet sans qu'il ne se soit rien passé.
  const end = useRef(onEnd);
  end.current = onEnd;
  const died = useRef(onDied);
  died.current = onDied;
  const wait = useRef(onWaiting);
  wait.current = onWaiting;

  // On ne range le résultat que lorsque **plus aucun** tour n'est en vol :
  // sinon un message de réorientation refermerait la tâche avant l'heure.
  useEffect(() => {
    if (s.turnSeq === 0 || s.inFlight > 0) return;
    end.current(thread, s.turnSeq, s.lastTurnText);
  }, [thread, s.turnSeq, s.inFlight, s.lastTurnText]);

  /**
   * **Le processus est mort, et aucune fin de tour ne viendra.**
   *
   * Emporter un tour en mourant est déjà traité : `acpStream` incrémente
   * `turnSeq` dans ce cas précis, et l'effet du dessus range la tâche sur un
   * texte vide. Mourir **entre** deux tours ne bouge rien du tout — ni le
   * numéro, ni le compteur en vol — donc rien ne se déclenche, la place reste
   * prise, et la tâche est `en_cours` pour de bon. C'est le trou que cet
   * effet-ci bouche, et le seul.
   *
   * **On ignore « morte » tant qu'on n'a pas vu le fil vivre.** L'état d'un fil
   * survit à la tâche : il vit avec la clé, pour toute la session de
   * l'application. Une tâche relancée sur un fil mort par sa course précédente
   * verrait donc « morte » à la première image — avant même que `start` ait
   * posé « démarrage » — et se refermerait sur le cadavre de la fois d'avant.
   * `idle` compte comme mort pour la même raison : c'est ce que `stop` laisse
   * derrière lui.
   */
  const lived = useRef(false);
  useEffect(() => {
    if (s.status === "starting" || s.status === "ready" || s.status === "busy") {
      lived.current = true;
      return;
    }
    if (s.status !== "dead" || !lived.current) return;
    died.current(thread);
  }, [thread, s.status]);

  /* Une permission qui attend bloque la tâche en silence, et il peut y en avoir
     une sur n'importe lequel des fils — pas seulement sur celui qu'on affiche.
     Annoncée ici, donc, et retirée en partant : un guetteur qui meurt sur une
     question laisserait le bandeau allumé sur un fil que plus personne ne
     regarde. */
  useEffect(() => {
    wait.current(thread, s.permission !== null);
    return () => wait.current(thread, false);
  }, [thread, s.permission]);

  return null;
}

/** Display order: what is waiting for the human first. */
const ORDER: Record<Task["state"], number> = {
  // “To discuss” comes first: it's the only state where someone is waiting for
  // an answer from you to be able to carry on.
  bloquee: 0,
  // Puis le cadrage : il attend un regard, et il l'attend **avant** qu'une
  // ligne soit écrite. Le laisser derrière ce qui est déjà fait, ce serait
  // relire des diffs pendant qu'une intention attend d'être validée.
  cadrage: 1,
  a_valider: 2,
  en_cours: 3,
  en_attente: 4,
  echouee: 4,
  terminee: 5,
};

export default function Workspace({
  projectId,
  mode,
  onLoaded,
  onWaiting,
}: {
  projectId: string;
  /** Workshop or columns. The right-hand panel stays the same in both. */
  mode: "board" | "conversations";
  onLoaded: (name: string) => void;
  /** Reports what is awaiting arbitration, for the window title. */
  onWaiting: (n: number) => void;
}) {
  const t = useT();
  const [project, setProject] = useState<Project | null>(null);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<"board" | "conversation">("board");

  const [list, setList] = useState<Task[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  /** Ce qui tourne, pour l'écran. `SLOTS` au plus. */
  const [slots, setSlots] = useState<Slot[]>([]);
  /**
   * Les mêmes créneaux, tenus pour **décider** au lieu d'afficher.
   *
   * Deux tâches qui finissent dans le même battement enchaînent chacune sur la
   * suivante, et toutes deux liraient le `slots` de leur rendu — inchangé,
   * puisque React ne le rafraîchit qu'après. Elles lanceraient la même tâche,
   * ou une de trop. La `ref` est écrite au moment du geste : la seconde voit ce
   * que la première vient de faire.
   */
  const held = useRef<Slot[]>([]);
  /** Ce qu'on retient de chaque exécution en cours. Vidé au commit. */
  const runs = useRef<Map<string, Run>>(new Map());
  /**
   * Les tâches dont on est en train d'écrire la fin.
   *
   * Une place est rendue avant que le résultat soit écrit — c'est voulu, la
   * suivante n'a pas à attendre la paperasse. Il existe donc un instant où une
   * tâche bien vivante ressemble trait pour trait à une orpheline : `en_cours`
   * sur le disque, aucun créneau pour elle. Cette liste est ce qui distingue
   * les deux, et rien d'autre ne le peut.
   */
  const settling = useRef<Set<string>>(new Set());
  /** Les fils qui attendent une permission — n'importe lequel, pas l'affiché. */
  const [asking, setAsking] = useState<ReadonlySet<string>>(new Set());
  const [committing, setCommitting] = useState<Task | null>(null);
  const [gitKey, setGitKey] = useState(0);

  /**
   * **La file : enchaîner sans être le déclencheur.**
   *
   * Un interrupteur, pas une liste. Ce qui part ensuite se lit déjà dans le
   * tableau — la file ne fait qu'en prendre la tête, et réordonner reste la
   * seule commande. Une file qu'on remplit à part serait un second ordre à
   * tenir d'accord avec le premier.
   *
   * Le miroir en `ref` parce que la fin de tour la consulte depuis une clôture
   * : la mettre en dépendance rejouerait l'effet à chaque bascule.
   *
   * **Allumée d'entrée**, parce qu'enchaîner est ce qu'on veut par défaut. Mais
   * l'état initial ne *lance* rien : il promet seulement qu'à la fin d'un tour,
   * la suivante partira. Ouvrir l'atelier ne démarre aucun agent — c'est la
   * différence avec le geste manuel, où cliquer c'est demander.
   */
  const [queue, setQueue] = useState(true);
  const queued = useRef(false);
  queued.current = queue;

  /**
   * Le fil qu'on montre quand on demande « la conversation ».
   *
   * **Un fil affiché, N fils surveillés** : la surveillance appartient aux
   * guetteurs (`Watch`), l'écran n'en montre qu'un — on ne lit pas deux
   * transcrits à la fois. Une permission qui attend passe devant : c'est le
   * seul cas où l'écran a quelque chose à faire, et l'ouvrir ailleurs
   * obligerait à chercher. Sinon le plus ancien créneau — arbitraire, mais
   * stable, ce qui vaut mieux qu'un fil qui change de tâche en cours de
   * lecture. Hors tâche, `main`, le fil des questions posées à l'atelier.
   */
  const thread = [...asking][0] ?? (slots[0] ? taskThread(slots[0].id) : MAIN);
  // Au-dessus des branches d'affichage : un fil se refroidit qu'on regarde
  // l'atelier, une conversation ou rien du tout.
  useAutoCompact(projectId);
  /**
   * Les fins de tour déjà rangées, en `<clé du fil>#<numéro de tour>`.
   *
   * **Un ensemble, et pas une seule valeur.** Tant que tout passait par `main`,
   * retenir le dernier tour suffisait. Maintenant les clés alternent, et
   * `turnSeq` ne repart jamais de zéro — il vit avec la clé, pour toute la
   * session de l'application. Relancer une tâche déjà exécutée retrouvait donc
   * son ancien numéro, différent du dernier retenu : l'effet se déclenchait
   * aussitôt sur le texte du tour précédent et refermait la tâche avec le
   * compte rendu d'avant, sans que rien n'ait tourné.
   */
  const consumed = useRef<Set<string>>(new Set());

  /**
   * Prendre une place, et la rendre.
   *
   * L'état et la `ref` bougent ensemble, ici et nulle part ailleurs : deux
   * écritures séparées finiraient par se contredire, et c'est la `ref` qu'on
   * croirait — celle qui décide.
   */
  const take = (id: string, mode: Slot["mode"]) => {
    const next = [...held.current, { id, mode }];
    held.current = next;
    setSlots(next);
    if (mode === "run") {
      runs.current.set(id, { before: new Set(), alone: next.length === 1 });
    }
    // Dès qu'ils sont deux, plus personne n'est seul — et ça ne se reprend pas,
    // même quand l'autre finit avant. Écrit ici, sur **toutes** les courses en
    // cours : c'est le seul endroit qui voie une place se prendre.
    if (next.length > 1) for (const r of runs.current.values()) r.alone = false;
  };

  const release = (id: string) => {
    const next = held.current.filter((s) => s.id !== id);
    held.current = next;
    setSlots(next);
  };

  const [prompting, setPrompting] = useState(false);
  const [draft, setDraft] = useState("");

  const [capturing, setCapturing] = useState(false);
  const [note, setNote] = useState("");
  const [saved, setSaved] = useState(false);

  /**
   * The register for reports, set by **the project**.
   *
   * Not a personal preference: the result is written once into a file everyone
   * re-reads. The shape, on the other hand, isn't negotiable — it is the
   * contract between the agent, the file and the screen.
   */
  const [style, setStyle] = useState("");
  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) => setStyle(s.reportStyle ?? ""))
      .catch(() => {});
  }, [projectId]);

  /**
   * The lens: see everything, or see only one area (charter §3).
   *
   * The chips are **derived from the tasks**, not from `domains.json`: an area
   * declared but empty has nothing to offer, and the list can't lie about what
   * it holds. Same principle as everywhere else here — collections come from
   * their members.
   *
   * **Here, and not further down.** This component has an early `return` while
   * the project isn't read: a hook declared after it would be skipped on that
   * render, and the order of hooks would change. No compiler says so.
   */
  const [lens, setLens] = useState<string | null>(null);
  const zones = useMemo(() => {
    const seen = new Map<string, number>();
    for (const t of list) {
      if (t.parent) continue;
      for (const d of t.domain ?? []) seen.set(d, (seen.get(d) ?? 0) + 1);
    }
    return [...seen.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    ) as [string, number][];
  }, [list]);

  /* Une commande longue qui démarre **n'ouvre plus la barre du bas**.
   *
   * Elle le faisait, et c'était juste tant que le lancement n'avait aucune
   * autre trace : sans elle on n'apprenait rien. Le fil porte maintenant sa
   * ligne et le bandeau au-dessus du champ la liste, donc l'ouverture d'office
   * ne prévient plus de rien — elle prend un tiers de l'écran pour une
   * information déjà à sa place, et au milieu de ce qu'on était en train de
   * lire.
   *
   * Le geste reste à un clic, et il appartient à celui qui veut lire. */

  // An area that empties must not leave an empty screen with no explanation.
  useEffect(() => {
    if (lens && !zones.some(([id]) => id === lens)) setLens(null);
  }, [zones, lens]);

  // Rend la liste qu'elle vient de lire : la file doit décider de la suite à
  // partir de l'état écrit, pas de celui qu'on avait avant le tour.
  const reload = useCallback(async () => {
    const next = await api.list(projectId);
    setList(next);
    onWaiting(next.filter((t) => t.state === "a_valider").length);
    return next;
  }, [projectId, onWaiting]);

  /** Ce que git voit de sale. Muet en cas d'échec : on ne bloque rien là-dessus. */
  const dirty = () =>
    invoke<Repo[]>("git_repos", { projectId }).catch(() => [] as Repo[]);

  /** Un fichier sale, à plat : le dépôt qui le porte, puis son chemin. */
  const mark = (repos: Repo[]) =>
    new Set(repos.flatMap((r) => r.changes.map((c) => `${r.path} ${c.path}`)));

  /**
   * Le chemin que l'agent nomme et celui que git nomme, rapprochés.
   *
   * **Par la fin, et pas par le début.** Git rend `src/lib/x.ts`, relatif au
   * dépôt ; l'agent rend un chemin absolu dont la tête varie avec ce qui
   * l'écrit — `C:\workspace\…` d'un outil, `/c/workspace/…` s'il est passé par
   * un shell, à la casse du lecteur près. La queue, elle, est la même des deux
   * côtés, et c'est la seule partie sur laquelle on peut s'appuyer.
   *
   * Deux fichiers de même nom dans deux dépôts différents ne se confondent pas
   * pour autant : ce qu'on compare porte déjà le chemin **dans** le dépôt, et
   * l'autre doit en plus être sale ici.
   */
  const samePath = (abs: string, rel: string) => {
    const a = abs.replace(/\\/g, "/").toLowerCase();
    const b = rel.replace(/\\/g, "/").toLowerCase();
    return a === b || a.endsWith(`/${b}`);
  };

  /**
   * Commiter ce que la tâche vient d'écrire — **et rien d'autre**.
   *
   * Les chemins sont nommés un par un, jamais `-A` : ce dépôt a déjà vu le
   * travail d'un autre agent partir dans un commit qui ne le concernait pas.
   *
   * **On attribue par ce qui a été écrit, plus par ce qui a changé.** La photo
   * d'avant répondait à « qu'est-ce qui a bougé depuis le départ », ce qui
   * suppose que personne d'autre n'écrit — une hypothèse de tâche unique
   * enfouie dans une soustraction qui n'en parlait pas. Le fil de la tâche, lui,
   * sait nommer ses écritures (`written`), et ça reste vrai à N fils.
   *
   * Trois temps, dans cet ordre :
   *
   * 1. Ce qui était sale **avant** le lancement reste dehors, quoi qu'il
   *    arrive — même si l'agent y a touché ensuite. C'est le travail de
   *    quelqu'un d'autre, et l'emporter est exactement ce qu'on s'interdit.
   *    `before` n'est donc plus la définition de « à moi », c'est un veto.
   * 2. Ce que le fil a écrit lui appartient, nommément.
   * 3. Le reste — voir plus bas, c'est le seul endroit qui devine encore, et il
   *    ne devine que quand la tâche était seule.
   *
   * Un commit par dépôt, même message : un projet en tient plusieurs, et
   * `CommitConfirm` fait déjà exactement ça.
   */
  const commitTask = async (task: Task): Promise<string> => {
    const refs: string[] = [];
    const rec = runs.current.get(task.id);
    // Absente, la course n'a rien à protéger et rien à revendiquer : on reste du
    // côté prudent — aucun veto, mais aucune déduction non plus.
    const before = rec?.before ?? new Set<string>();
    // Absolus, et pas encore rapprochés de ce que git voit : `samePath` fait
    // le pont. Lu après la fin du tour — couper le processus ne vide pas le
    // déroulé, c'est le processus qui est un cache, pas le transcrit.
    const wrote = written(taskThread(task.id));

    for (const r of await dirty()) {
      const fresh = r.changes
        .map((c) => c.path)
        .filter((p) => !before.has(`${r.path} ${p}`));

      const mine = fresh.filter((p) =>
        wrote.some((w) => samePath(w, r.path ? `${r.path}/${p}` : p))
      );

      /* Apparu pendant le tour sans passer par un outil d'édition : un
         `cargo fmt`, un générateur lancé en commande, un sous-agent qui écrit
         depuis son propre fil.

         **Seule, la tâche les prend ; accompagnée, elle les laisse.** Rien ne
         les rattache à qui que ce soit, et les donner au premier qui finit
         écrirait un mensonge dans un endroit permanent — un `git log` qui
         remonte vers la mauvaise tâche ne se rattrape pas.

         Les laisser ne les perd pas : un fichier non commité **reste sale**, et
         le panneau Git le montre à l'endroit exact où l'on va chercher ce qui
         n'est pas rangé. C'est l'annonce, et elle ne coûte aucun mécanisme. */
      const orphans = rec?.alone ? fresh.filter((p) => !mine.includes(p)) : [];

      const paths = [...mine, ...orphans];
      if (paths.length === 0) continue;
      const hash = await invoke<string>("git_commit", {
        projectId,
        repo: r.path,
        message: `${task.title}\n\nTask: ${task.id}`,
        paths,
      });
      refs.push(r.path ? `${r.name}@${hash}` : hash);
    }
    return refs.join(", ");
  };

  /**
   * Les prochaines en attente, dans l'ordre du tableau.
   *
   * Réordonner reste la commande. Celles qui tiennent déjà un créneau sont
   * retirées : leur bascule en `en_cours` est écrite sur le disque, mais la
   * liste qu'on a en main date d'avant, et deux créneaux qu'on remplit d'un
   * coup partiraient sur la même tâche.
   */
  const upNext = (all: Task[]) =>
    all
      .filter((k) => !k.parent && k.state === "en_attente")
      .filter((k) => !held.current.some((s) => s.id === k.id))
      .sort((a, b) => b.updated.localeCompare(a.updated));

  /**
   * Remplir ce qui est libre.
   *
   * En série et non en parallèle : chaque lancement écrit l'état de sa tâche et
   * relit la liste, et deux départs simultanés se marcheraient dessus sur ce
   * fichier-là. Ce qui tourne ensemble, c'est ce qui suit — les agents, pas les
   * lancements.
   */
  const fill = async (all: Task[]) => {
    for (const task of upNext(all)) {
      if (held.current.length >= SLOTS) return;
      await launch.current.run?.(task);
    }
  };

  /**
   * Ce qui se passe quand une tâche de la file vient de finir.
   *
   * Trois temps, et le premier commande les deux autres : on regarde comment
   * elle s'est terminée, on range ce qu'elle a écrit, on remplit ce qu'elle
   * vient de libérer.
   */
  const advance = async (doneId: string, all: Task[]) => {
    const done = all.find((k) => k.id === doneId);

    /* **Un échec arrête la file, et ça se tient fermement.** Les suivantes
       tourneraient sur un arbre cassé — le danger n'est pas qu'elles échouent,
       c'est qu'elles réparent autour, et on retrouve un tas au lieu d'une
       panne. Réserve honnête : on ne voit ici que les échecs durs. Une tâche
       qui se déclare finie en ayant cassé le build passe pour un succès.

       Et depuis que la file est allumée par défaut, cette extinction-là est un
       **signal** : l'interrupteur baissé ne veut plus dire « on n'enchaîne pas
       aujourd'hui », il veut dire « la chaîne s'est arrêtée, viens voir ». */
    if (!done || done.state === "echouee" || done.state === "bloquee") {
      runs.current.delete(doneId);
      setQueue(false);
      return;
    }

    try {
      const refs = await commitTask(done);
      if (refs) {
        await api.setCommit(projectId, doneId, refs);
        setGitKey((k) => k + 1);
      }
    } catch (e) {
      // Un commit refusé n'annule pas le travail, mais il arrête la file : la
      // suivante écrirait par-dessus un arbre qu'on n'a pas su ranger.
      console.error(e);
      setQueue(false);
      return;
    } finally {
      // Après `commitTask`, qui la lit — et quoi qu'il arrive, sinon la carte
      // d'une course finie servirait de veto à la prochaine du même nom.
      runs.current.delete(doneId);
    }

    // Plus rien à enchaîner ? La file reste allumée et ne fait rien. L'éteindre
    // ici baisserait l'interrupteur sans que personne l'ait touché, et on
    // retrouverait la position par défaut abandonnée sans explication.
    await fill(all);
  };

  /**
   * Un tour vient de finir sur un fil qu'un guetteur surveille.
   *
   * **Le registre des tours rangés vit ici**, et pas dans le guetteur : celui-ci
   * meurt avec sa tâche, et renaîtrait vierge pour une relance. Or `turnSeq` ne
   * repart jamais de zéro — il vit avec la clé du fil, pour toute la session de
   * l'application. Une tâche relancée retrouvait donc son ancien numéro et se
   * refermait aussitôt sur le compte rendu d'avant, sans que rien n'ait tourné.
   *
   * Le rangement lui-même est commun avec la mort du fil : voir `file`.
   */
  const ended = (thread: string, seq: number, text: string) => {
    const key = `${thread}#${seq}`;
    if (consumed.current.has(key)) return;
    consumed.current.add(key);
    file(thread, text);
  };

  /**
   * **Le fil est mort sans rendre de tour.**
   *
   * Pas de registre ici, et c'est voulu : le créneau *est* le verrou. `release`
   * écrit `held.current` sur-le-champ — c'est déjà ce sur quoi repose
   * l'enchaînement de deux tâches finies dans le même battement — donc de deux
   * appels qui se suivent, le second ne trouve plus rien à ranger. Une mort qui
   * emporte un tour passe par les deux chemins ; le premier arrivé range, et
   * l'ordre n'a pas d'importance.
   *
   * Passer par `consumed` aurait au contraire *manqué* le cas : une mort entre
   * deux tours porte le numéro du tour précédent, déjà rangé, et l'appel serait
   * reparti sans rien faire.
   */
  const died = (thread: string) => file(thread, "", true);

  /**
   * Ranger ce qu'un fil vient de rendre, et libérer sa place.
   *
   * La place est rendue **avant** le rangement : ce qui suit peut durer —
   * écrire le résultat, commiter, enchaîner — et garder le créneau pendant ce
   * temps ferait attendre une place déjà libre.
   */
  const file = (thread: string, text: string, dead = false) => {
    const slot = held.current.find((s) => taskThread(s.id) === thread);
    if (!slot) return;
    release(slot.id);
    // Entre la place rendue et le résultat écrit, la tâche est `en_cours` sans
    // créneau — exactement la signature d'une orpheline. Le balayage la
    // prendrait pour telle et écrirait par-dessus ; on le lui interdit le temps
    // que ça passe.
    settling.current.add(slot.id);
    // `catch` avant `finally`, et pas l'inverse : un rangement qui échoue —
    // le disque, un fichier verrouillé — rejetterait dans le vide, et la tâche
    // resterait `en_cours` sans que rien ne l'ait dit. Consigné ici, relevé par
    // le balayage juste après, puisqu'on aura bien rendu la marque.
    const done = () => settling.current.delete(slot.id);
    const fail = (e: unknown) => console.error(e);
    if (slot.mode === "frame") void framed(slot.id, text).catch(fail).finally(done);
    else void ran(slot.id, text, dead).catch(fail).finally(done);
  };

  /**
   * Fin du tour de cadrage : on range les quatre champs et on s'arrête là.
   *
   * Rien ne s'exécute derrière — c'est tout l'objet. Si l'agent n'a rien rendu
   * d'exploitable, la tâche retombe en attente plutôt que de partir en travaux
   * sur un cadrage qu'on n'a pas pu lire.
   */
  const framed = async (id: string, text: string) => {
    const f = parseFraming(text);
    if (f) await api.setFraming(projectId, id, f);
    // Le fil n'est pas coupé ici, contrairement à la fin d'une exécution :
    // cadrer, c'est lire le code, et l'exécution qui suit part du même fil. La
    // rouvrir à neuf ferait relire ce qu'on vient de payer.
    await reload();
  };

  /** Fin d'une exécution : le compte rendu, le fil qu'on ferme, la suite. */
  const ran = async (id: string, text: string, dead = false) => {
    const parsed = parseTaskResult(text);
    if (parsed) {
      await api.setResult(projectId, id, parsed.resume, parsed.checks, parsed.notes);
    } else {
      // We never lose the result: failing a structure, we keep the text, and
      // we say so.
      //
      // Et on ne dit pas la même chose selon la raison. « Rien d'exploitable »
      // accuse l'agent d'avoir mal répondu ; mort en route, il n'a pas répondu
      // du tout, et son travail est peut-être entier sur le disque. Confondre
      // les deux enverrait relire un compte rendu là où il faut regarder git.
      await api.setResult(
        projectId,
        id,
        text.trim().slice(-1500) ||
          (dead
            ? "L'agent s'est arrêté en plein travail : aucun compte rendu. Ce qu'il avait écrit est peut-être encore là, non commité — le panneau Git le dira."
            : "L'agent n'a rien rendu d'exploitable."),
        []
      );
    }

    /* **Le fil meurt avec la tâche**, et c'est ce qui empêche la file
       d'accumuler. Le compte rendu est écrit, le transcript reste sur le
       disque : il n'y a plus rien à garder en contexte, et la tâche suivante
       n'a aucune raison de payer la lecture de celle-ci. */
    await streamOf(taskThread(id)).stop().catch(() => {});

    const all = await reload();
    if (queued.current) await advance(id, all);
  };

  /**
   * **Ce qui restait `en_cours` alors que plus rien ne tournait.**
   *
   * Les créneaux vivent dans cette fenêtre ; la bascule en `en_cours`, elle,
   * est écrite sur le disque au premier geste du lancement. Un rechargement
   * sépare les deux : la mémoire repart vide, le fichier dit toujours « en
   * cours », et plus personne n'ira ramasser le résultat. La tâche reste dans
   * cet état pour toujours — le panneau montre « démarrage de l'agent… » sous
   * un fil que rien n'alimente, la carte n'offre pas de suppression, et
   * `task_start` refuse **toutes** les autres au nom de celle-là.
   *
   * **Le montage de l'atelier est l'instant où l'on peut trancher**, et c'est
   * le seul. Un projet est ouvert dans une fenêtre au plus — `open_project`
   * va chercher celle qui le tient plutôt que d'en ouvrir une seconde — donc
   * l'atelier qui démarre est le seul endroit d'où une tâche de ce projet peut
   * partir. S'il n'en a lancé aucune, aucune ne tourne. Ailleurs la question
   * n'aurait pas de réponse sûre ; ici elle en a une.
   *
   * **Vers `a_valider`, et pas vers `en_attente`.** On ne sait pas où la tâche
   * s'est arrêtée : au premier geste, ou le travail fini et commité. La
   * remettre en attente la ferait relancer par la file — qui est allumée par
   * défaut — et refaire un travail peut-être déjà livré. `a_valider` ne relance
   * rien, met la tâche devant l'humain, et libère les autres.
   *
   * Rien n'est écrit dans le fichier pour l'expliquer : un `a_valider` sans
   * compte rendu **dit déjà** que l'agent n'a rien rapporté, et le panneau le
   * lit de là plutôt que d'une phrase qu'il aurait fallu stocker.
   */
  const orphansIn = (all: Task[]) =>
    all.filter(
      (t) =>
        t.state === "en_cours" &&
        // **Les sous-tâches ne sont pas à nous.** Celles qui portent un parent
        // sont pilotées par l'aperçu, dans sa propre boucle et sa propre
        // fenêtre : `upNext` les écarte déjà pour cette raison, et les ramasser
        // ici couperait sous ses pieds une retouche en plein travail.
        !t.parent &&
        // Celles que cette fenêtre tient tournent pour de bon — un `task_start`
        // arrivé pendant qu'on lisait la liste, par exemple.
        !held.current.some((s) => s.id === t.id) &&
        // Et celles dont on est justement en train d'écrire la fin.
        !settling.current.has(t.id)
    );

  const adopt = useCallback(
    async (orphans: Task[]) => {
      if (orphans.length === 0) return;
      for (const t of orphans) {
        await api.setState(projectId, t.id, "a_valider").catch((e) => {
          console.error(e);
        });
      }
      await reload();
    },
    [projectId, reload]
  );

  const reconciled = useRef<string | null>(null);
  const reconcile = useCallback(
    async (all: Task[]) => {
      if (reconciled.current === projectId) return;
      reconciled.current = projectId;
      await adopt(orphansIn(all));
    },
    // `orphansIn` ne lit que des `ref` et son argument : le rejouer à chaque
    // rendu ne changerait rien, et la garde `reconciled` tient de toute façon.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, adopt]
  );

  /**
   * **Le filet, pour tout ce que les deux autres n'attrapent pas.**
   *
   * Le montage tranche à l'ouverture, le guetteur tranche sur une mort. Reste
   * ce qui casse entre les deux : un rangement qui échoue à écrire, une place
   * rendue sur un chemin qu'on n'a pas prévu. Le symptôme est toujours le même
   * — `en_cours`, aucun créneau — et la conséquence aussi : le tableau se fige,
   * et `task_start` refuse tout au nom d'une tâche qui ne tourne pas.
   *
   * **Deux passages, pas un.** Un seul relèverait les instants où l'atelier est
   * simplement en train de faire son travail entre deux écritures. Voir la même
   * tâche orpheline trente secondes plus tard, elle, ne s'explique plus par une
   * course : `settling` couvre les fenêtres légitimes, qui se comptent en
   * millisecondes.
   *
   * On relit le disque plutôt que la liste en mémoire : c'est le fichier qui
   * fait foi, et le prix est une trentaine de petits fichiers par demi-minute.
   */
  const suspect = useRef<Set<string>>(new Set());
  useEffect(() => {
    // Les soupçons ne traversent pas un changement de projet : deux tâches nées
    // dans la même seconde portent le même identifiant, et l'une hériterait de
    // la mise en accusation de l'autre — confirmée du premier coup, sans le
    // second passage qui est toute la garantie.
    suspect.current = new Set();
    const tick = async () => {
      const now = orphansIn(await api.list(projectId));
      const ids = new Set(now.map((t) => t.id));
      const confirmed = now.filter((t) => suspect.current.has(t.id));
      suspect.current = ids;
      if (confirmed.length === 0) return;
      console.warn(
        "[atelier] tâches en_cours sans exécution, reprises :",
        confirmed.map((t) => t.id).join(", ")
      );
      await adopt(confirmed);
    };
    const id = setInterval(() => void tick(), 30_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, adopt]);

  useEffect(() => {
    void ipc.getProject(projectId).then((p) => {
      setProject(p);
      setReady(true);
      if (p) onLoaded(p.name);
    });
    void reload().then(reconcile);
  }, [projectId, onLoaded, reload, reconcile]);

  // Tasks live in files, and the preview creates them too. Without this
  // listener, the board ignored everything not born in it.
  useEffect(
    () => subscribe(listen("tasks://changed", () => void reload())),
    [reload]
  );

  /* Ctrl+ù : show or hide the bottom bar.
   *
   * `ù` is on the `Quote` key of an AZERTY keyboard, and on nothing at all
   * elsewhere — so we test both what was typed and where it was typed, the
   * same way the new-window shortcut does. In the capture phase, or a focused
   * field would swallow it. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.key !== "ù" && e.code !== "Quote") return;
      e.preventDefault();
      bottom.toggle();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  // Ctrl+K: create a task. In the capture phase, to run before any field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.code !== "KeyK" && e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      e.stopPropagation();
      setPrompting(true);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  /* A chip clicked in a conversation opens the record here.
   *
   * The workshop is the only screen that can: running a task, ticking a check
   * and closing it are its handlers. The conversation only says which task —
   * see `store/openTask`.
   *
   * **Above the early return, like every hook here.** Placed below it, these
   * two didn't exist while the project was being read and appeared once it
   * was: React counts more hooks than in the previous render and refuses to
   * go on — the whole screen replaced by a stack trace. Nothing in the types
   * says it. */
  useOpenTask(useCallback((id: string) => setOpenId(id), []));

  /**
   * « Lance cette tâche », demandé depuis une conversation.
   *
   * **Le lancement reste ici**, et c'est volontaire : il ouvre la session,
   * envoie le brief et surveille la fin du tour. Rust ne sait rien faire de
   * tout ça, et le dupliquer là-bas ferait deux chemins de lancement à tenir
   * d'accord. L'outil MCP ne fait donc que **demander** — c'est l'atelier qui
   * exécute, exactement comme quand on clique.
   *
   * **Et notre bascule en `en_cours` sert d'accusé de réception.** `task_start`
   * l'attend sur le disque avant de répondre : s'il ne la voit pas, il dit à
   * l'agent que la tâche n'est **pas** partie, au lieu d'annoncer un lancement
   * qui n'a eu lieu nulle part. Rien à ajouter pour ça — le premier geste de
   * `run` est déjà ce signal.
   *
   * Le projet est filtré : quatre fenêtres ouvertes, et un lancement demandé
   * dans l'une partirait dans les quatre.
   *
   * Au-dessus du retour anticipé, comme tous les hooks ici — et `run` n'existe
   * que plus bas, d'où la boîte qu'on renseigne après lui.
   */
  const launch = useRef<{ run?: (t: Task) => Promise<void>; list: Task[] }>({
    list: [],
  });
  useEffect(
    () =>
      subscribe(
        listen<{ projectId: string; id: string }>("tasks://start", (e) => {
          if (e.payload.projectId !== projectId) return;
          const task = launch.current.list.find((t) => t.id === e.payload.id);
          if (task) void launch.current.run?.(task);
        })
      ),
    [projectId]
  );

  if (!ready) return <div {...cn("booting")} />;

  /** Plus une place : le geste « lancer » n'a plus rien à proposer. */
  const full = slots.length >= SLOTS;

  // A pending permission would block the task silently: a discreet signal,
  // arbitration in the conversation. The two-step rule.
  const needsAnswer = asking.size > 0 && view !== "conversation";

  /**
   * Une place est-elle libre pour cette tâche-ci ?
   *
   * Deux refus, pas un : le créneau, et la tâche elle-même. Une tâche déjà
   * partie qu'on relance depuis une autre fenêtre, ou reprise par la file sur
   * une liste d'avant, doublerait son agent sur le même fil.
   */
  const free = (task: Task) =>
    held.current.length < SLOTS &&
    !held.current.some((s) => s.id === task.id);

  /**
   * Premier temps : il lit, il ne touche à rien, il rend ce qu'il a compris.
   *
   * C'est l'invariant 1, et il n'existait nulle part : on validait le diff
   * faute de pouvoir valider l'intention. Cinq lignes lues avant coûtent cent
   * fois moins que quatre cents lignes de diff après.
   */
  const frame = async (task: Task) => {
    if (!free(task)) return;
    take(task.id, "frame");
    try {
      const th = streamOf(taskThread(task.id));
      await th.start(projectId);
      await th.prompt(framePrompt(task.request), { echoText: task.request });
    } catch (e) {
      release(task.id);
      console.error(e);
    }
  };

  const run = async (task: Task) => {
    if (!free(task)) return;
    take(task.id, "run");
    await api.setState(projectId, task.id, "en_cours");
    await reload();

    // Avant la première écriture, jamais après : c'est la seule photo qui
    // distingue ce que la tâche a fait de ce qui traînait déjà. Par tâche, et
    // pas par fenêtre : deux tâches ne partent pas au même instant, et une
    // photo commune daterait de la première pour les deux.
    const rec = runs.current.get(task.id);
    if (rec) rec.before = mark(await dirty());

    // We do NOT switch to the conversation: running a task must not eject you
    // from the board. The card says “running”, which is enough — and watching
    // an agent work is precisely what we want to stop doing.
    try {
      // Idempotent start: if the session exists, we get it back — celle du
      // cadrage, quand il y en a eu un.
      const th = streamOf(taskThread(task.id));
      await th.start(projectId);
      // We send the technical prompt, but we show the human request.
      await th.prompt(taskPrompt(task.request, style), {
        echoText: task.request,
      });
    } catch (e) {
      release(task.id);
      runs.current.delete(task.id);
      await api.setState(projectId, task.id, "echouee");
      await reload();
      // Le lancement lui-même a échoué : rien ne sert d'enchaîner.
      setQueue(false);
      console.error(e);
    }
  };

  /**
   * Allumer ou éteindre la file.
   *
   * L'éteindre **n'interrompt pas** ce qui tourne : couper un agent au milieu
   * d'un tour perdrait son travail et son compte rendu. Ça décide de la suite,
   * ce qui est exactement ce que le mot veut dire.
   *
   * L'allumer, en revanche, **remplit tout de suite** ce qui est libre : le
   * geste est une demande. C'est ce qui le sépare de l'état initial, allumé lui
   * aussi mais qui ne fait que promettre — personne n'a rien demandé en ouvrant
   * l'atelier.
   *
   * Plus de place, ou rien à lancer : la file reste allumée et ne fait rien.
   * `fill` s'en occupe, et l'éteindre ici rendrait le clic sans effet visible,
   * le bouton se rebaissant seul.
   */
  const toggleQueue = () => {
    if (queue) return setQueue(false);
    setQueue(true);
    void fill(list);
  };

  // Ce que l'écouteur ci-dessus appellera. Renseigné ici parce que `run` et
  // `list` n'existent qu'à partir d'ici ; tant qu'il ne l'est pas, un
  // lancement demandé ne trouve personne, ce qui est exactement vrai.
  launch.current = { run, list };

  const create = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setPrompting(false);
    const task = await api.create(projectId, text);
    await reload();
    void frame(task);
  };

  const capture = async () => {
    const text = note.trim();
    if (!text) return;
    await invoke("capture_create", {
      projectId,
      capture: { text, url: "", service: "" },
      stamp: new Date().toLocaleString("fr-FR", {
        dateStyle: "short",
        timeStyle: "short",
      }),
    });
    setNote("");
    setSaved(true);
    window.setTimeout(() => setSaved(false), 1800);
  };

  // Subtasks aren't cards: they are their parent's progress. Leaving them at
  // the same level would turn a batch of six touch-ups into seven lines to
  // follow — exactly the plan dump we forbid ourselves.
  const sorted = [...list]
    .filter((t) => !t.parent)
    .filter((t) => !lens || (t.domain ?? []).includes(lens))
    .sort(
      (a, b) =>
        ORDER[a.state] - ORDER[b.state] || b.updated.localeCompare(a.updated)
    );

  /* Ce que la file a devant elle. Volontairement **hors lentille** : la
     lentille cadre ce qu'on regarde, pas ce qui s'exécute — et le même bouton
     existe dans le panneau des conversations, qui n'en a pas. Un bouton qui
     ferait deux choses selon la surface serait pire que pas de bouton. */
  const waiting = list.filter(
    (t) => !t.parent && t.state === "en_attente"
  ).length;

  const progress = (id: string) => {
    const kids = list.filter((t) => t.parent === id);
    if (kids.length === 0) return null;
    const done = kids.filter(
      (t) => t.state === "terminee" || t.state === "a_valider"
    ).length;
    return `${done} sur ${kids.length}`;
  };

  /**
   * Corriger la nature. **L'écran d'abord** : corriger une étiquette ne peut
   * pas être refusé, et attendre le disque ferait clignoter le menu.
   */
  const setNature = (task: Task, nature: string) => {
    setList((l) => l.map((x) => (x.id === task.id ? { ...x, nature } : x)));
    void api.setNature(projectId, task.id, nature).catch(() => {});
  };

  /** Retirer une tâche, et ses sous-tâches avec elle — comme le fait Rust. */
  const removeTask = (task: Task) => {
    const gone = new Set([
      task.id,
      ...list.filter((k) => k.parent === task.id).map((k) => k.id),
    ]);
    setList((l) => l.filter((x) => !gone.has(x.id)));
    void api.remove(projectId, task.id).catch(() => void reload());
  };

  const open = list.find((t) => t.id === openId) ?? null;

  return (
    <div {...cn("Workspace")}>
      {/* Un guetteur par tâche qui tourne. Ils n'affichent rien : ils sont ici
          parce qu'un crochet ne se met pas dans une boucle, et qu'un composant
          par élément est la façon dont React laisse varier un nombre d'abonnés.
          En tête de l'arbre, pour qu'un changement de vue — atelier, colonnes,
          conversation — ne les démonte pas au milieu d'un tour. */}
      {slots.map((sl) => (
        <Watch
          key={sl.id}
          thread={taskThread(sl.id)}
          onEnd={ended}
          onDied={died}
          onWaiting={(th, on) =>
            setAsking((w) => {
              if (w.has(th) === on) return w;
              const next = new Set(w);
              if (on) next.add(th);
              else next.delete(th);
              return next;
            })
          }
        />
      ))}
      {mode === "conversations" ? (
        // The right-hand panel doesn't move: git, services and notes hold for
        // the project, not for a mode. Its width, though, is yours.
        <SplitPane id="workspace-side" min={260} max={640} initial={340}>
          <Conversations projectId={projectId} />
          <div {...cn("sidePane")}>
            <Services projectId={projectId} />
            <Git projectId={projectId} refreshKey={gitKey} />
            <Deploys projectId={projectId} refreshKey={gitKey} />
            {/* Between the environment and the plan: in conversation mode,
                knowing what is open saves going back to the workshop to ask. It
                isn't in the workshop, where tasks are already the centre. */}
            {/* Les mêmes gestes que sur une carte : en mode conversation, ce
                panneau est la seule vue des tâches, et y renvoyer à l'atelier
                pour lancer ce qu'on vient de décider en écrivant serait le
                détour que ce panneau existe pour éviter. */}
            <TaskList
              tasks={list}
              busy={full}
              queue={queue}
              onQueue={toggleQueue}
              onOpen={setOpenId}
              onRun={(t) => void run(t)}
              onNature={setNature}
              onDelete={removeTask}
            />
            {/* Au-dessus du forfait, et c'est la même question à deux échelles :
                l'un dit ce qui reste pour la semaine, l'autre ce que va coûter
                le prochain message selon le fil où on l'écrit. Sa place est ici
                plus qu'à l'atelier — c'est en écrivant qu'on choisit un fil. */}
            <Threads projectId={projectId} />
            {/* Sous les fils, et pas au-dessus : les fils sont ce qui existe,
                les sujets ce qu'on aimerait qu'ils suivent. On regarde d'abord
                ce qui est ouvert. */}
            <Subjects projectId={projectId} />
            <Quota />
          </div>
        </SplitPane>
      ) : view === "conversation" && project ? (
        // Le fil suivi, pas `main` : venir « voir travailler l'agent » n'a de
        // sens que sur celui qui travaille. Hors tâche, c'est bien `main`, qui
        // reste le fil des questions posées à l'atelier.
        <Conversation projectId={projectId} thread={thread} />
      ) : (
        <main {...cn("body")}>
          {/* Left: what comes in. Centre: what is being done.
              Right: the environment. The board reads as a flow. */}
          <aside {...cn("inbox")}>
            <Captures projectId={projectId} onCreated={() => void reload()} />
          </aside>

          <div {...cn("tasks")}>
            {needsAnswer && (
              <button
                {...cn("pending")}
                onClick={() => setView("conversation")}
              >
                <TriangleAlert size={13} strokeWidth={1.75} />
                {t("workspace.permissionWaiting")}
              </button>
            )}

            {zones.length > 0 && (
              <div {...cn("lens")}>
                <button
                  {...cn("chip", { on: lens === null })}
                  onClick={() => setLens(null)}
                >
                  All
                </button>
                {zones.map(([id, n]) => (
                  <button
                    key={id}
                    {...cn("chip", { on: lens === id })}
                    onClick={() => setLens(lens === id ? null : id)}
                  >
                    {id}
                    <span {...cn("chipCount")}>{n}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Toujours là, même sans rien en attente : c'est un interrupteur,
                pas une conséquence de la liste. Le faire apparaître avec la
                première tâche obligeait à attendre pour pouvoir décider — et
                cachait la position par défaut à qui n'a encore rien à faire. */}
            <button
              {...cn("queue", { on: queue })}
              onClick={toggleQueue}
              title={t("tasks.queueHow")}
            >
              <FastForward size={13} strokeWidth={1.75} />
              {t(queueKey(queue, waiting), { n: String(waiting) })}
            </button>

            {sorted.length === 0 ? (
              <div {...cn("empty")}>
                <p>{lens ? t("workspace.nothingIn", { lens }) : t("workspace.noTasks")}</p>
                <button {...cn(":btn")} onClick={() => setPrompting(true)}>
                  <Plus size={14} strokeWidth={1.75} />
                  {t("workspace.newTask")}
                  <kbd>Ctrl+K</kbd>
                </button>
              </div>
            ) : (
              <div {...cn("grid")}>
                {sorted.map((t) => (
                  <TaskCard
                    key={t.id}
                    task={t}
                    subtasks={list.filter((k) => k.parent === t.id)}
                    busy={full}
                    progress={progress(t.id)}
                    onOpen={() => setOpenId(t.id)}
                    onRun={() => void run(t)}
                    onNature={(n) => setNature(t, n)}
                    onDelete={
                      // Not from under an agent writing into it.
                      t.state === "en_cours" ? undefined : () => removeTask(t)
                    }
                  />
                ))}
              </div>
            )}
          </div>

          <aside {...cn("side")}>
            <Services projectId={projectId} />
            <Git projectId={projectId} refreshKey={gitKey} />
            {/* Under git, deliberately: push above, what the push became just
                below — the eye follows the delivery downwards. */}
            <Deploys projectId={projectId} refreshKey={gitKey} />
            {/* Au-dessus du forfait, et c'est la même question posée à deux
                échelles : celui-ci dit ce qui reste pour la semaine, celui-là
                ce que le prochain message va coûter là où on va l'écrire. */}
            <Threads projectId={projectId} />
            <Quota />
            {/* The workshop has no tabs: notes are called up from the bottom of
                the column. In conversations mode they have their own. */}
            <NotesDock projectId={projectId} />
          </aside>
        </main>
      )}

      {prompting && (
        <Modal
          title={t("workspace.newTask")}
          subtitle={t("workspace.newTaskHint")}
          onClose={() => setPrompting(false)}
        >
          <textarea
            {...cn("draft")}
            autoFocus
            value={draft}
            placeholder={t("workspace.taskPlaceholder")}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void create();
              }
            }}
          />
          <div {...cn("draftActions")}>
            <button
              {...cn(":btn", ":primary")}
              disabled={!draft.trim() || full}
              onClick={() => void create()}
            >
              {t("workspace.createAndRun")}
            </button>
            {full && (
              <span {...cn("hint")}>{t("workspace.taskRunning")}</span>
            )}
          </div>
        </Modal>
      )}

      {open && (
        <TaskDetail
          task={open}
          // Les enfants viennent d'ici : le détail ne connaît qu'une tâche, et
          // la filiation se lit dans la liste complète — c'est déjà comme ça
          // que le tableau calcule sa progression.
          kids={list.filter((k) => k.parent === open.id)}
          // Le lien latéral, résolu des deux côtés au même endroit que la
          // filiation. `find` peut ne rien rendre : l'origine a pu être
          // supprimée depuis, et un renvoi vers rien ne s'affiche pas.
          origin={list.find((t) => t.id === open.born) ?? null}
          births={list.filter((t) => t.born === open.id)}
          onOpen={setOpenId}
          // Valider le cadrage, c'est lancer : l'exécution part avec le brief
          // qu'on vient de lire, pas avec la demande d'origine.
          onApprove={() => void run(open)}
          // Corriger plutôt que rejeter. On repart en cadrage avec la phrase en
          // plus — l'agent n'a pas à tout reprendre pour un mot de travers.
          onReframe={(fix) => {
            if (!free(open)) return;
            take(open.id, "frame");
            // Le fil de cette tâche, celui qui porte déjà le cadrage qu'on
            // corrige — pas `main`, qui n'en sait rien.
            void streamOf(taskThread(open.id)).prompt(framePrompt(`${open.request}

Correction : ${fix}`), {
              echoText: fix,
            });
          }}
          projectId={projectId}
          busy={full}
          onClose={() => setOpenId(null)}
          onRun={() => {
            setOpenId(null);
            void run(open);
          }}
          onToggle={async (i, done) => {
            await api.toggleCheck(projectId, open.id, i, done);
            await reload();
          }}
          // Approval opens the commit surface: integration is a human act, and
          // it leaves a consultable trace.
          onDone={() => {
            setOpenId(null);
            setCommitting(open);
          }}
        />
      )}

      {committing && (
        <CommitConfirm
          task={committing}
          projectId={projectId}
          onClose={() => setCommitting(null)}
          onCommitted={async (hash) => {
            await api.setCommit(projectId, committing.id, hash);
            setCommitting(null);
            setGitKey((k) => k + 1);
            await reload();
          }}
          onSkip={async () => {
            await api.setState(projectId, committing.id, "terminee");
            setCommitting(null);
            await reload();
          }}
        />
      )}

      {capturing && (
        <div {...cn("capture")}>
          <textarea
            autoFocus
            value={note}
            placeholder={t("workspace.capturePlaceholder")}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void capture();
              }
              if (e.key === "Escape") setCapturing(false);
            }}
          />
          {saved && <span {...cn("saved")}>captured</span>}
          <button
            {...cn(":btn", ":primary")}
            disabled={!note.trim()}
            onClick={() => void capture()}
          >
            {t("workspace.capture")}
          </button>
        </div>
      )}

      {/* Under everything, across the whole width — which is the only reason
          it exists. It takes an implicit row of the grid, so it pushes the
          content up rather than covering it. */}
      <BottomBar projectId={projectId} />

      {/* None of this means anything in columns: the task and the capture
          belong to the workshop, and “Conversation” already switches there. */}
      <footer {...cn("foot", { hidden: mode === "conversations" })}>
        <button {...cn(":btn", ":sm")} onClick={() => setPrompting(true)}>
          <Plus size={13} strokeWidth={1.75} />
          {t("workspace.task")}
        </button>
        <button
          {...cn(":btn", ":sm", capturing ? undefined : ":ghost")}
          onClick={() => setCapturing((v) => !v)}
        >
          <Crosshair size={13} strokeWidth={1.75} />
          {t("workspace.capture")}
        </button>
        <button
          {...cn(":btn", ":sm", ":ghost")}
          onClick={() =>
            setView((v) => (v === "conversation" ? "board" : "conversation"))
          }
        >
          {view === "conversation" ? (
            <>
              <PanelsTopLeft size={13} strokeWidth={1.75} />
              {t("workspace.board")}
            </>
          ) : (
            <>
              <MessageSquare size={13} strokeWidth={1.75} />
              {t("prefs.conversation")}
            </>
          )}
        </button>
      </footer>
    </div>
  );
}
