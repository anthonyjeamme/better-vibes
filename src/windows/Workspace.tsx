import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TriangleAlert } from "lucide-react";
import { ipc } from "../ipc";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { subscribe } from "../lib/subscribe";
import { blockedBy, schedulable } from "../lib/footprint";
import { MAIN } from "../agentIpc";
import { peek, streamOf, useAgentTurn, written } from "../store/agentStream";
import ChantierEngine from "../components/ChantierEngine";
import ProcessEngine from "../components/ProcessEngine";
import { act as chainActOf, chain, peekChain, stakeOf } from "../store/chain";
import CommitConfirm, { type Repo } from "../components/CommitConfirm";
import Deploys from "../components/Deploys";
import Git from "../components/Git";
import {
  parseTaskResult,
  taskPrompt,
  followPrompt,
  tasks as api,
  taskThread,
  type Task,
} from "../tasks";
import { framePrompt, parseFraming } from "../lib/framing";
import Conversation from "./Conversation";
import Conversations from "./Conversations";
import Captures from "../components/Captures";
import FileFinder from "../components/FileFinder";
import FileTree from "../components/FileTree";
import Modal from "../components/Modal";
import Quota from "../components/Quota";
import Services from "../components/Services";
import Worktrees from "../components/Worktrees";
import Links from "../components/Links";
import Threads from "../components/Threads";
import Inbox from "../components/Inbox";
import { useAutoCompact } from "../store/compact";
import { usePanels, type PanelId } from "../store/panels";
import SplitPane from "../components/SplitPane";
import BottomBar from "../components/BottomBar";
import TaskDetail from "../components/TaskDetail";
import { useOpenTask } from "../store/openTask";
import { openTaskTab } from "../store/openTaskTab";
import { bottom } from "../store/bottom";
import { sidebar, useSidebar } from "../store/sidebar";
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
 * **Le commit est coupé, le temps de le reprendre.**
 *
 * Il emportait des centaines de fichiers qui n'étaient pas à la tâche — ce
 * qui traînait dans l'arbre avant elle. Faux dans un endroit permanent, c'est
 * pire que rien : pour l'instant une tâche se **clôt** et quitte la liste, et
 * ce qu'elle a écrit reste sale, visible dans le panneau Git. Le rangement
 * (`commitTask`, `CommitConfirm`) est gardé tel quel pour y revenir.
 */
const COMMIT = false;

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
 * `useAgentTurn`, et un crochet ne se met pas dans une boucle : React exige le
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
  const s = useAgentTurn(thread);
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
   * Emporter un tour en mourant est déjà traité : `agentStream` incrémente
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
    wait.current(thread, s.permission !== null || s.elicitation !== null);
    return () => wait.current(thread, false);
  }, [thread, s.permission, s.elicitation]);

  return null;
}

/**
 * L'arbre des fichiers à gauche de tout, ou rien du tout.
 *
 * **Rangée, la colonne n'est pas montée**, et ce n'est pas un détail de rendu :
 * `FileTree` garde en mémoire le contenu des dossiers dépliés, et un arbre
 * caché continuerait de les tenir pour personne. La rouvrir relit — c'est aussi
 * la seule fraîcheur qu'on offre, faute de guetteur du système de fichiers.
 */
function Sided({
  on,
  tree,
  children,
}: {
  on: boolean;
  tree: ReactNode;
  children: ReactNode;
}) {
  if (!on) return <>{children}</>;
  return (
    <SplitPane id="workspace-files" side="left" min={160} max={480} initial={230}>
      <>{children}</>
      {tree}
    </SplitPane>
  );
}

export default function Workspace({
  projectId,
  onLoaded,
  onWaiting,
}: {
  projectId: string;
  onLoaded: (name: string) => void;
  /** Reports what is awaiting arbitration, for the window title. */
  onWaiting: (n: number) => void;
}) {
  const t = useT();
  const [ready, setReady] = useState(false);
  /**
   * Le fil d'une tâche, ouvert pour trancher — et rien d'autre.
   *
   * **Ce qui reste du tableau qui vient de partir.** Une permission qui attend
   * bloque une tâche en silence, sur un fil qui n'est la colonne de personne :
   * les conversations ne montrent que celles qu'on a ouvertes, et un fil
   * `task:…` n'en est pas une. Sans cette surface, la seule issue serait de
   * tuer l'agent.
   *
   * Une modale, donc, et pas une vue : on vient répondre oui ou non, puis on
   * repart. Ouvrir un écran entier pour deux boutons ferait perdre la colonne
   * qu'on était en train de lire.
   */
  const [arbitrating, setArbitrating] = useState(false);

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
  /** Monte quand le dépôt change de dossier : rien de ce que l'arbre a lu ne vaut plus. */
  const [moves, setMoves] = useState(0);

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
   * Les zones déclarées du projet, pour l'allocation.
   *
   * En `ref` et pas en état : personne ne les affiche ici, elles ne servent
   * qu'à `fill`, qui est appelé depuis des clôtures. Un état forcerait un rendu
   * pour une liste que l'écran ignore.
   *
   * **Relues à chaque ouverture, jamais écrites.** `domains.json` se modifie à
   * la main ; on ne surveille pas le fichier, parce qu'une zone ajoutée en
   * cours de séance vaudra au prochain démarrage et que l'inverse — remanier le
   * découpage pendant que des tâches tournent dessus — n'est pas un moment
   * qu'on veut rendre confortable.
   */
  const zones = useRef<string[]>([]);
  useEffect(() => {
    void invoke<{ id: string }[]>("domains_read", { projectId })
      .then((list) => {
        zones.current = list.map((d) => d.id);
      })
      // Illisible ou absent : on reste sur la liste vide, donc tout se
      // sérialise. Se tromper vers la prudence est le bon sens de l'erreur ici.
      .catch(() => undefined);
  }, [projectId]);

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
  /** Le dernier numéro de tour d'un fil au moment où une course le prend. */
  const floor = useRef<Map<string, number>>(new Map());

  /**
   * Prendre une place, et la rendre.
   *
   * L'état et la `ref` bougent ensemble, ici et nulle part ailleurs : deux
   * écritures séparées finiraient par se contredire, et c'est la `ref` qu'on
   * croirait — celle qui décide.
   */
  const take = (id: string, mode: Slot["mode"]) => {
    // Les tours d'avant ne sont pas ceux de cette course. Un fil coupé en plein
    // tour — une tâche annulée — laisse un numéro que personne n'a rangé, et le
    // guetteur qui renaît pour la relance le prendrait pour une fin.
    floor.current.set(taskThread(id), peek(taskThread(id)).turnSeq);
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
  /** La palette de fichiers, ouverte au clavier et par rien d'autre. */
  const [finding, setFinding] = useState(false);
  const filesOpen = useSidebar();

  // La colonne retrouve l'état qu'elle avait **pour ce projet** — voir
  // `store/sidebar`, même règle que la colonne de droite.
  useEffect(() => sidebar.adopt(projectId), [projectId]);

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
   * L'arrangement de la colonne de droite : ce qu'elle porte, et dans quel
   * ordre. Composé depuis le crayon de la barre de titre — voir `PanelPicker`.
   *
   * **Ici, et pas plus bas.** Ce composant a un `return` anticipé tant que le
   * projet n'est pas lu : un crochet déclaré après lui n'existerait pas à ce
   * rendu-là, et React compterait un nombre de crochets différent au suivant.
   * Aucun compilateur ne le dit.
   */
  const shown = usePanels();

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
      // **Celles d'un onglet d'enchaînement d'abord, dans l'ordre d'envoi.**
      // On les a tapées l'une après l'autre pour qu'elles partent dans cet
      // ordre-là ; le reste garde celui du tableau.
      .sort((a, b) =>
        a.chain && b.chain
          ? a.created.localeCompare(b.created) || a.id.localeCompare(b.id)
          : a.chain
            ? -1
            : b.chain
              ? 1
              : b.updated.localeCompare(a.updated)
      );

  /**
   * Remplir ce qui est libre.
   *
   * En série et non en parallèle : chaque lancement écrit l'état de sa tâche et
   * relit la liste, et deux départs simultanés se marcheraient dessus sur ce
   * fichier-là. Ce qui tourne ensemble, c'est ce qui suit — les agents, pas les
   * lancements.
   *
   * **Une place libre ne suffit plus.** `schedulable` retire d'abord celles
   * dont la zone est déjà tenue : c'est l'invariant 3 de la charte, deux
   * empreintes qui se recouvrent ne tournent jamais ensemble. Il saute les
   * bloquées au lieu de s'arrêter dessus, donc une grosse tâche en tête ne
   * sérialise pas ce qui la suit.
   *
   * La liste des zones connues vient de `domains.json`. Vide — le projet n'en
   * déclare aucune, ou le fichier n'a pas encore été lu — tout se sérialise :
   * c'est le cas nul, et c'est le comportement qu'on avait avant celui-ci.
   */
  const fill = async (all: Task[]) => {
    const byId = new Map(all.map((k) => [k.id, k]));
    // Une tâche qui tient un créneau sans être dans la liste qu'on a en main
    // vient d'être écrite : sans domaine connu, elle prend le verrou universel,
    // ce qui est le choix prudent.
    const running = held.current.map((s) => byId.get(s.id) ?? { id: s.id, domain: [] });

    for (const task of schedulable(upNext(all), running, zones.current, SLOTS)) {
      if (held.current.length >= SLOTS) return;
      await launch.current.go?.(task);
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
      // Rien n'est commité pour l'instant : voir `COMMIT`.
      const refs = COMMIT ? await commitTask(done) : "";
      if (refs) {
        // Une retouche commite par-dessus : on garde la trace des deux.
        await api.setCommit(projectId, doneId, done.commit ? `${done.commit}, ${refs}` : refs);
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
    if (seq <= (floor.current.get(thread) ?? 0)) return;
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
    // Une tâche en mode confirmation qui retombe en attente serait reprise
    // par la file, recadrée, et ainsi de suite sans fin. On la pose devant
    // l'humain à la place : « à discuter », le cadrage n'a pas pu se lire.
    else if (launch.current.list.find((k) => k.id === id)?.confirm) {
      await api.setState(projectId, id, "bloquee");
    }
    // Le fil n'est pas coupé ici, contrairement à la fin d'une exécution :
    // cadrer, c'est lire le code, et l'exécution qui suit part du même fil. La
    // rouvrir à neuf ferait relire ce qu'on vient de payer.
    const all = await reload();
    // La place qu'il rend sert à la suivante : un cadrage n'attend pas qu'on
    // le valide pour libérer son créneau.
    if (queued.current) await fill(all);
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

  /* Ctrl+B : ranger ou sortir la colonne des fichiers.
   *
   * **La seule des trois qui laisse passer.** Ctrl+B met déjà en gras dans le
   * composeur et dans le bloc-notes (`Composer`, `Pad`), et une capture qui
   * mange la touche partout aurait supprimé le gras sans le dire. On ne prend
   * donc la main que si la frappe ne vient pas d'un champ : c'est ce qui permet
   * aux deux gestes de coexister — au prix, assumé, que le raccourci ne réponde
   * pas quand le curseur est dans le champ de message. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.code !== "KeyB" && e.key.toLowerCase() !== "b") return;
      const from = e.target as HTMLElement | null;
      if (
        from?.isContentEditable ||
        from?.tagName === "INPUT" ||
        from?.tagName === "TEXTAREA"
      ) {
        return;
      }
      e.preventDefault();
      sidebar.toggle();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  /* Ctrl+P : ouvrir un fichier par son nom.
   *
   * Même façon que Ctrl+K, à côté duquel il vit — et `preventDefault` compte
   * ici plus qu'ailleurs : sans lui, la webview comprend « imprimer » et sort
   * une boîte de dialogue système qu'on ne lui a pas demandée. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.code !== "KeyP" && e.key.toLowerCase() !== "p") return;
      e.preventDefault();
      e.stopPropagation();
      setFinding(true);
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
  const launch = useRef<{
    run?: (t: Task) => Promise<void>;
    /** Ce que la file appelle : cadrer d'abord si la tâche le demande. */
    go?: (t: Task) => Promise<void>;
    list: Task[];
  }>({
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

  /**
   * **Ce que l'onglet d'enchaînement lit.** Publié ici parce que c'est ici que
   * vivent la liste et les créneaux — voir `store/chain`.
   */
  useEffect(() => {
    chain.publish({
      tasks: list,
      framing: new Set(slots.filter((s) => s.mode === "frame").map((s) => s.id)),
      queue,
    });
  }, [list, slots, queue]);
  useEffect(() => () => chain.bind(null), []);

  /**
   * **La file des enchaînements, dite au téléphone.**
   *
   * Elle ne vit qu'ici, avec les créneaux : c'est cette fenêtre qui la fait
   * tourner. On la diffuse donc à qui porte le pont (`store/bridge.ts`), à
   * chaque changement et toutes les trente secondes — ce battement est aussi
   * ce qui dit « la fenêtre du projet est ouverte ». Fermée, il s'arrête, et le
   * téléphone apprend que rien n'avance plus.
   */
  useEffect(() => {
    const say = () =>
      void emit("chain://view", {
        projectId,
        queue,
        framing: slots.filter((s) => s.mode === "frame").map((s) => s.id),
        tasks: list
          .filter((k) => k.chain && k.state !== "terminee")
          .map((k) => ({
            id: k.id,
            chain: k.chain,
            title: k.title,
            state: k.state,
            created: k.created,
            started: k.started,
            updated: k.updated,
            result: k.result.slice(0, 6000),
          })),
      });
    say();
    const beat = setInterval(say, 30_000);
    return () => clearInterval(beat);
  }, [list, slots, queue, projectId]);
  useEffect(() => () => void emit("chain://gone", { projectId }), [projectId]);

  /** Ce que le téléphone demande à une file — par le pont, qui n'a pas les
   *  gestes : ils sont ici. */
  useEffect(
    () =>
      subscribe(
        listen<{
          projectId: string;
          action: "send" | "approve" | "cancel" | "retry" | "closeAll" | "resume";
          chain?: string;
          id?: string;
          text?: string;
          confirm?: boolean;
        }>("chain://act", (e) => {
          const a = e.payload;
          if (a.projectId !== projectId || !chainActOf) return;
          if (a.action === "send" && a.chain && a.text) {
            const title = a.text.split("\n").map((l) => l.trim()).find(Boolean);
            void chainActOf.send(a.chain, a.text, !!a.confirm, title !== a.text ? title : undefined);
          } else if (a.action === "approve" && a.id) chainActOf.approve(a.id);
          else if (a.action === "cancel" && a.id) void chainActOf.cancel(a.id);
          else if (a.action === "retry" && a.id) void chainActOf.retry(a.id);
          else if (a.action === "closeAll" && a.chain) void chainActOf.closeAll(a.chain);
          else if (a.action === "resume") chainActOf.resume();
        })
      ),
    [projectId]
  );

  /**
   * **Fermer la fenêtre arrête tout ce qui tourne**, et on le dit avant.
   *
   * Les agents meurent avec elle ; ce qui attendait dans un onglet
   * d'enchaînement ne partira pas. Sans rien en jeu, la fenêtre se ferme sans
   * rien demander : l'alerte ne vaut que si elle est rare.
   */
  const [leaving, setLeaving] = useState<{ running: number; waiting: number } | null>(
    null
  );
  const leave = useRef(false);
  useEffect(() => {
    const un = getCurrentWindow().onCloseRequested((e) => {
      if (leave.current) return;
      const running = held.current.length;
      const { waiting } = stakeOf(peekChain());
      if (running + waiting === 0) return;
      e.preventDefault();
      setLeaving({ running, waiting });
    });
    return () => void un.then((f) => f());
  }, []);

  if (!ready) return <div {...cn("booting")} />;

  /** Plus une place : le geste « lancer » n'a plus rien à proposer. */
  const full = slots.length >= SLOTS;

  /**
   * La zone qui retient une tâche en attente, pour l'écran.
   *
   * Même règle que celle qui décide (`fill`), lue depuis le même module : deux
   * arithmétiques séparées finiraient par diverger, et l'écran dirait « bloquée
   * par l'agent » d'une tâche que la file vient de lancer.
   *
   * On lit `slots` et non `held.current` : ici on affiche, donc on veut ce que
   * le rendu connaît. La `ref` sert à décider, pas à peindre.
   */
  const heldZone = (task: Task) => {
    const byId = new Map(list.map((k) => [k.id, k]));
    const running = slots.map((s) => byId.get(s.id) ?? { id: s.id, domain: [] });
    return blockedBy(task, running, zones.current);
  };

  // A pending permission would block the task silently: a discreet signal,
  // arbitration in the conversation. The two-step rule.
  const needsAnswer = asking.size > 0 && !arbitrating;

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

  /**
   * `follow` : une retouche écrite dans une tâche déjà rendue. Même course
   * qu'une exécution — la place, la photo de l'arbre, le compte rendu, le
   * commit — seul le message change.
   */
  const run = async (task: Task, follow?: string) => {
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
      await th.prompt(
        follow ? followPrompt(follow, style) : taskPrompt(task.request, style),
        { echoText: follow ?? task.request }
      );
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
  /**
   * Ce que la file lance : cadrer d'abord si la tâche le demande.
   *
   * Seulement depuis `en_attente` — une tâche cadrée est en `cadrage`, et c'est
   * l'humain qui la fait partir (`onApprove`), pas la file.
   */
  const go = (task: Task) =>
    task.confirm && task.state === "en_attente" ? frame(task) : run(task);

  launch.current = { run, go, list };

  /**
   * **Arrêter une tâche, où qu'elle en soit.**
   *
   * Pas encore partie, ou arrêtée sur son cadrage : rien n'a été écrit, elle
   * est `annulee`. En plein travail : on coupe l'agent, et elle est
   * `interrompue` — ce qu'il avait écrit reste sale dans l'arbre, et la
   * suivante ne l'emportera pas dans son commit (`before` le lui interdit).
   *
   * La place est rendue **avant** de tuer l'agent : le guetteur disparaît avec
   * elle, et la mort du fil ne trouvera plus rien à ranger.
   */
  const cancel = async (id: string) => {
    const slot = held.current.find((s) => s.id === id);
    const task = launch.current.list.find((k) => k.id === id);
    if (slot) {
      release(id);
      runs.current.delete(id);
    }
    // Un cadrage fini garde son fil ouvert pour l'exécution qui devait suivre.
    if (slot || task?.state === "cadrage" || task?.state === "bloquee") {
      await streamOf(taskThread(id)).stop().catch(() => {});
    }
    await api.setState(
      projectId,
      id,
      slot?.mode === "run" ? "interrompue" : "annulee"
    );
    const all = await reload();
    if (queued.current) await fill(all);
  };

  /** Remettre en file, à la fin — une tâche annulée, interrompue ou échouée. */
  const retry = async (id: string) => {
    await api.setState(projectId, id, "en_attente");
    // Relancer, c'est demander : la file repart si elle s'était arrêtée.
    setQueue(true);
    await fill(await reload());
  };

  chain.bind({
    send: async (chainId, text, confirm, title) => {
      await api.create(projectId, title ?? text, title ? text : undefined, {
        chain: chainId,
        confirm,
      });
      setQueue(true);
      await fill(await reload());
    },
    cancel,
    retry,
    approve: (id) => {
      const task = list.find((k) => k.id === id);
      if (task) void run(task);
    },
    resume: () => {
      setQueue(true);
      void fill(list);
    },
    // Même geste que « Clore » dans une tâche, sans commit : voir `COMMIT`.
    closeAll: async (chainId) => {
      const done = launch.current.list.filter(
        (k) => k.chain === chainId && k.state === "a_valider"
      );
      for (const k of done) await api.setState(projectId, k.id, "terminee");
      await reload();
    },
    halt: async (chainId) => {
      const doomed = launch.current.list.filter(
        (k) =>
          k.chain === chainId &&
          (k.state === "en_cours" ||
            k.state === "en_attente" ||
            k.state === "cadrage" ||
            held.current.some((s) => s.id === k.id))
      );
      for (const k of doomed) await cancel(k.id);
    },
  });

  /** On quitte pour de bon : tout ce qui tourne est arrêté, et noté. */
  const quit = async () => {
    setLeaving(null);
    leave.current = true;
    // La file s'éteint d'abord : chaque annulation remplit ce qui se libère,
    // et on ne veut pas lancer une tâche pour la tuer dans la foulée.
    queued.current = false;
    setQueue(false);
    const doomed = [
      ...held.current.map((s) => s.id),
      ...launch.current.list
        .filter(
          (k) => k.chain && (k.state === "en_attente" || k.state === "cadrage")
        )
        .map((k) => k.id),
    ];
    for (const id of new Set(doomed)) await cancel(id).catch(() => {});
    await getCurrentWindow().destroy();
  };

  const create = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setPrompting(false);
    const task = await api.create(projectId, text);
    await reload();
    void frame(task);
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

  /**
   * Un identifiant de panneau, et ce qu'il dessine.
   *
   * **Le seul endroit qui traduit l'un en l'autre**, et c'est pour ça qu'il est
   * une fonction et pas une table : chaque panneau a ses branchements — la clé
   * de rafraîchissement de git, les gestes des tâches — et une table de
   * composants les ferait tous passer par un jeu de propriétés commun qui
   * n'existe pas.
   *
   * L'ordre, lui, n'est plus écrit ici : il est dans `store/panels`, composé
   * par l'humain. Ce qui reste vrai des anciennes explications de mise en page
   * — le forfait sous les fils, git au-dessus des déploiements — n'est plus une
   * règle, c'est simplement l'arrangement livré par défaut.
   */
  const panel = (id: PanelId) => {
    switch (id) {
      case "services":
        return (
          <>
            <Services projectId={projectId} />
            <Worktrees projectId={projectId} refreshKey={gitKey} onMoved={() => {
              setGitKey((k) => k + 1);
              setMoves((n) => n + 1);
            }} />
          </>
        );
      case "git":
        return <Git projectId={projectId} refreshKey={gitKey} />;
      case "deploys":
        return <Deploys projectId={projectId} refreshKey={gitKey} />;
      case "inbox":
        return <Inbox projectId={projectId} />;
      case "tasks":
        /* Les mêmes gestes que sur une carte : ce panneau est la seule vue des
           tâches, et renvoyer ailleurs pour lancer ce qu'on vient de décider en
           écrivant serait le détour qu'il existe pour éviter. */
        return (
          <TaskList
            tasks={list}
            busy={full}
            queue={queue}
            onQueue={toggleQueue}
            onCreate={() => setPrompting(true)}
            onOpen={setOpenId}
            onRun={(k) => void run(k)}
            onNature={setNature}
            onDelete={removeTask}
            held={heldZone}
            live={(k) => slots.some((sl) => sl.id === k.id)}
          />
        );
      case "threads":
        return <Threads projectId={projectId} />;
      case "links":
        return <Links projectId={projectId} />;
      case "quota":
        return <Quota />;
      case "captures":
        /* Ce que l'aperçu a recueilli à la voix, et qui attend d'être découpé.
           Le tableau était sa maison ; il n'y en a plus, donc c'est un panneau
           comme un autre — éteint par défaut, parce que personne ne l'a
           demandé. */
        return <Captures projectId={projectId} onCreated={() => void reload()} />;
    }
  };

  /**
   * **La fiche d'une tâche, où qu'elle s'affiche.** En modale par-dessus
   * l'atelier, ou dans un onglet de conversation (`Conversations`, onglet
   * `task`). Une seule définition des gestes : un onglet qui aurait les siens
   * finirait par lancer, valider ou clore autrement que la modale.
   */
  const detail = (task: Task, close: () => void, inline = false) => (
    <TaskDetail
      task={task}
      // Les enfants viennent d'ici : le détail ne connaît qu'une tâche, et
      // la filiation se lit dans la liste complète — c'est déjà comme ça
      // que le tableau calcule sa progression.
      kids={list.filter((k) => k.parent === task.id)}
      // Le lien latéral, résolu des deux côtés au même endroit que la
      // filiation. `find` peut ne rien rendre : l'origine a pu être
      // supprimée depuis, et un renvoi vers rien ne s'affiche pas.
      origin={list.find((t) => t.id === task.born) ?? null}
      births={list.filter((t) => t.born === task.id)}
      onOpen={setOpenId}
      // Valider le cadrage, c'est lancer : l'exécution part avec le brief
      // qu'on vient de lire, pas avec la demande d'origine.
      onApprove={() => void run(task)}
      // Corriger plutôt que rejeter. On repart en cadrage avec la phrase en
      // plus — l'agent n'a pas à tout reprendre pour un mot de travers.
      onReframe={async (fix) => {
        if (!free(task)) return;
        take(task.id, "frame");
        // Le fil de cette tâche, celui qui porte déjà le cadrage qu'on
        // corrige — pas `main`, qui n'en sait rien. Démarré d'abord : après
        // un redémarrage de l'application, il n'y a plus de session.
        try {
          const th = streamOf(taskThread(task.id));
          await th.start(projectId);
          await th.prompt(framePrompt(`${task.request}

Réponse de l'humain : ${fix}`), {
            echoText: fix,
          });
        } catch (e) {
          release(task.id);
          console.error(e);
        }
      }}
      projectId={projectId}
      busy={full}
      live={slots.some((sl) => sl.id === task.id)}
      onClose={close}
      // En modale, lancer referme la fiche ; dans un onglet, on reste là
      // pour regarder partir ce qu'on vient de lancer.
      onRun={() => {
        if (!inline) close();
        void run(task);
      }}
      // On reste sur la tâche : c'est là qu'on regarde la retouche tourner.
      onFollow={(text) => void run(task, text)}
      onToggle={async (i, done) => {
        await api.toggleCheck(projectId, task.id, i, done);
        await reload();
      }}
      // Clore, sans commit : voir `COMMIT`. La tâche quitte la liste.
      onDone={async () => {
        close();
        if (COMMIT) return setCommitting(task);
        await api.setState(projectId, task.id, "terminee");
        await reload();
      }}
      inline={inline}
      onTab={
        inline
          ? undefined
          : () => {
              close();
              openTaskTab(task.id, task.title);
            }
      }
    />
  );

  return (
    <div {...cn("Workspace")}>
      <ProcessEngine projectId={projectId} />
      <ChantierEngine projectId={projectId} />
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
      {/* La colonne des fichiers borde tout le reste, y compris la colonne de
          droite : c'est l'arborescence du dépôt, pas un panneau de l'atelier.
          Rangée, elle n'est pas montée du tout — un arbre replié continuerait
          de tenir ses dossiers lus en mémoire pour personne. */}
      <Sided on={filesOpen} tree={<FileTree key={moves} projectId={projectId} />}>
      {/* Les colonnes, et ce qui les borde. Sa largeur est à toi ; ce qu'elle
          porte aussi, depuis le crayon de la barre de titre. */}
      <SplitPane id="workspace-side" min={260} max={640} initial={340}>
        <Conversations
          projectId={projectId}
          renderTask={(id, close) => {
            const task = list.find((t) => t.id === id);
            return task ? detail(task, close, true) : null;
          }}
        />
        <div {...cn("sidePane")}>
          {/* Au-dessus de tout, et hors arrangement : une tâche bloquée sur une
              autorisation ne se range pas derrière une préférence d'affichage.
              Rien ne s'ouvre tout seul — c'est un signal, on décide d'aller
              voir. */}
          {needsAnswer && (
            <button {...cn("pending")} onClick={() => setArbitrating(true)}>
              <TriangleAlert size={13} strokeWidth={1.75} />
              {t("workspace.permissionWaiting")}
            </button>
          )}
          {shown
            .filter((p) => p.on)
            .map((p) => (
              <Fragment key={p.id}>{panel(p.id)}</Fragment>
            ))}
        </div>
      </SplitPane>
      </Sided>

      {finding && (
        <FileFinder projectId={projectId} onClose={() => setFinding(false)} />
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

      {open && detail(open, () => setOpenId(null))}

      {committing && (
        <CommitConfirm
          task={committing}
          projectId={projectId}
          onClose={() => setCommitting(null)}
          onCommitted={async (hash) => {
            await api.setCommit(
              projectId,
              committing.id,
              committing.commit ? `${committing.commit}, ${hash}` : hash
            );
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

      {leaving && (
        <Modal
          title={t("chain.quitTitle")}
          subtitle={t("chain.stake", {
            running: String(leaving.running),
            waiting: String(leaving.waiting),
          })}
          onClose={() => setLeaving(null)}
        >
          <p {...cn("hint")}>{t("chain.quitHint")}</p>
          <div {...cn("draftActions")}>
            <button {...cn(":btn", ":primary")} data-autofocus onClick={() => setLeaving(null)}>
              {t("chain.keepOpen")}
            </button>
            <button {...cn(":btn")} onClick={() => void quit()}>
              {t("chain.stopAndClose")}
            </button>
          </div>
        </Modal>
      )}

      {/* Le fil qui attend, le temps de répondre. `thread` met une permission
          en attente devant tout le reste — c'est le seul cas où l'écran a
          quelque chose à faire. */}
      {arbitrating && (
        <Modal
          title={t("workspace.arbitrate")}
          subtitle={t("workspace.arbitrateHint")}
          wide
          fill
          onClose={() => setArbitrating(false)}
        >
          <Conversation projectId={projectId} thread={thread} />
        </Modal>
      )}

      {/* Under everything, across the whole width — which is the only reason
          it exists. It takes an implicit row of the grid, so it pushes the
          content up rather than covering it. */}
      <BottomBar projectId={projectId} />
    </div>
  );
}
