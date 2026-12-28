import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronDown,
  CircleDashed,
  CornerUpLeft,
  Flag,
  Gavel,
  Glasses,
  GitCommitHorizontal,
  ListChecks,
  MessageSquarePlus,
  PanelTop,
  Play,
  Send,
  Target,
  Trash2,
  X,
} from "lucide-react";
import getClassName from "../lib/classname";
import { useContextMenu } from "./ContextMenu";
import { useT } from "../i18n";
import { streamOf, useAgentStream } from "../store/agentStream";
import { Markdown } from "./Markdown";
import Modal from "./Modal";
import Said from "./Said";
import Stream from "./Stream";
import Composer, { type ComposerHandle } from "./composer/Composer";
import { NEVER_BLOB, writeAttachments } from "../lib/attachments";
import { tasks as api, taskThread, type Task, type TaskState } from "../tasks";
import type { Entry } from "../store/agentStream";

/** Une remarque posée sur un but. Le reste de la capture ne nous sert pas ici. */
interface Capture {
  stamp: string;
  text: string;
  task: string;
}
import styles from "./TaskDetail.module.scss";

const cn = getClassName(styles);

/** Ce dans quoi on peut écrire pour affiner : une tâche rendue, coupée, ou
 *  arrêtée sur une question — y répondre, c'est la relancer. */
const followable = (s: TaskState) =>
  s === "a_valider" ||
  s === "terminee" ||
  s === "interrompue" ||
  s === "echouee" ||
  s === "bloquee";

/**
 * Un bloc de la colonne de droite : un bandeau, un chevron, et ce qu'il replie.
 *
 * `<details>` et pas un état de React : le repli est une chose que le
 * navigateur sait faire — au clavier, à la souris, et sans qu'on ait à s'en
 * souvenir d'un rendu à l'autre. C'est déjà comme ça que le déroulé replie les
 * pensées et les commandes.
 */
function Panel({
  label,
  icon,
  children,
}: {
  label: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <details {...cn("panel")} open>
      <summary {...cn("panelHead")}>
        {icon}
        <span {...cn("panelName")}>{label}</span>
        <ChevronDown size={13} strokeWidth={2} {...cn("chevron")} />
      </summary>
      <div {...cn("panelBody")}>{children}</div>
    </details>
  );
}

/**
 * Une remarque posée sur un but.
 *
 * **Son propre composant parce qu'elle porte un menu**, et `useContextMenu` est
 * un hook : appelé dans le `map`, il serait dans une boucle, donc une remarque
 * de plus ou de moins changerait le nombre de hooks de l'écran. C'est le
 * plantage que React ne laisse pas venir, et il est déjà parti en production une
 * fois (`scripts/check-hooks.mjs`).
 *
 * La date **au-dessus** et pas à gauche : une colonne de dates mange le tiers
 * de la largeur pour une information qu'on ne lit qu'en second, alors que la
 * hauteur, elle, ne coûte rien — le panneau défile déjà.
 */
function Remark({ at, text, onDrop }: { at: string; text: string; onDrop: () => void }) {
  const t = useT();
  const { open, portal } = useContextMenu([
    {
      label: t("common.delete"),
      onSelect: onDrop,
      danger: true,
      icon: <Trash2 size={13} strokeWidth={1.75} />,
    },
  ]);

  return (
    <li {...cn("remark")} onContextMenu={open}>
      <div {...cn("remarkHead")}>
        <span {...cn("when")}>{at}</span>
        {/* Au survol seulement : trois croix alignées en permanence font d'un
            journal une liste de choses à supprimer. */}
        <button {...cn("drop")} title={t("common.delete")} onClick={onDrop}>
          <X size={11} strokeWidth={2.5} />
        </button>
      </div>
      <span>{text}</span>
      {portal}
    </li>
  );
}

/**
 * A task's arbitration screen.
 *
 * What there is to check is a **tickable list**, never a paragraph. And when
 * the task is running, its transcript is here — no need to switch to the
 * conversation to know what's happening.
 */
export default function TaskDetail({
  task,
  kids,
  origin,
  births,
  projectId,
  busy,
  live,
  onClose,
  onRun,
  onToggle,
  onDone,
  onOpen,
  onApprove,
  onReframe,
  onFollow,
  inline = false,
  onTab,
}: {
  task: Task;
  /** Ses sous-tâches. Vide pour une tâche ordinaire, et c'est le cas courant. */
  kids: Task[];
  /**
   * La tâche dont celle-ci est née, si elle existe encore.
   *
   * Résolue par l'appelant comme les enfants : le détail ne connaît qu'une
   * tâche, et un identifiant qui ne mène à rien — origine supprimée depuis —
   * n'affiche simplement pas de renvoi.
   */
  origin: Task | null;
  /** Celles qui sont nées de celle-ci. Le lien lu dans l'autre sens. */
  births: Task[];
  projectId: string;
  busy: boolean;
  /**
   * **Un agent la tient en ce moment**, cadrage compris.
   *
   * Le cadrage tourne sans toucher à l'état : la tâche reste `en_attente` sur
   * le disque pendant que l'agent lit. Lu sur l'état seul, l'écran montrait un
   * agent au travail et, en dessous, « Lancer » — un geste que `free` refusait
   * de toute façon, sans un mot.
   */
  live: boolean;
  onClose: () => void;
  onRun: () => void;
  onToggle: (index: number, done: boolean) => void;
  onDone: () => void;
  onOpen: (id: string) => void;
  /** Le cadrage est validé : l'exécution part. */
  onApprove: () => void;
  /** Le cadrage tombe à côté : on le renvoie avec une phrase. */
  onReframe: (fix: string) => void;
  /** Une retouche sur une tâche rendue : l'agent repart sur le même fil. */
  onFollow: (text: string) => void;
  /** Dans un onglet de conversation plutôt que par-dessus l'écran. */
  inline?: boolean;
  /**
   * La passer en onglet : son fil se lit et se discute comme une
   * conversation, **et elle reste une tâche** — même file, même validation,
   * même commit. Absent quand on y est déjà.
   */
  onTab?: () => void;
}) {
  const t = useT();
  /**
   * **Le fil de CETTE tâche, pas le fil principal.**
   *
   * Une tâche tourne dans le sien — `streamOf(taskThread(id))`, côté atelier.
   * Ici on s'abonnait à `MAIN` : la fenêtre regardait donc un fil où il ne se
   * passait rien, `live` restait vide, et le « Démarrage de l'agent… » de plus
   * bas tenait l'écran du début à la fin. Pendant ce temps la tâche travaillait
   * normalement et se terminait — quatre minutes de travail invisible, puis un
   * transcrit qui apparaît d'un coup une fois close.
   *
   * Le même défaut existait côté Rust, corrigé une fois déjà : « sending the
   * key made the whole stream land in a slot nobody was watching » (`agentIpc.rs`).
   * C'est la même erreur, du côté qui écoute.
   */
  const thread = taskThread(task.id);
  const s = useAgentStream(thread);
  /** Le texte du champ, pour savoir s'il y a quelque chose à envoyer. Ce qui
   *  part est relu dans l'éditeur : c'est lui qui sait où sont les images. */
  const [steer, setSteer] = useState("");
  const composer = useRef<ComposerHandle>(null);
  const onFiles = useCallback(
    (files: File[]) => writeAttachments(projectId, files),
    [projectId]
  );
  /** La correction qu'on renvoie à un cadrage qui tombe à côté. */
  const [fix, setFix] = useState("");
  /** Ce qu'on est en train de jeter dans la frontière. */
  const [jot, setJot] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const running = task.state === "en_cours" || live;
  const remaining = task.checks.filter((c) => !c.done).length;

  /**
   * **Le fil entier, pas le seul tour en cours.** Une tâche se reprend : ce
   * qu'on a dit la fois d'avant est le contexte de ce qu'on écrit maintenant.
   *
   * En mémoire tant que l'application ne s'est pas relancée ; sinon relu sur
   * le disque — la session est coupée à la fin de chaque exécution, mais son
   * transcrit reste, et c'est lui qu'on montre.
   */
  const [saved, setSaved] = useState<Entry[]>([]);
  const inMemory = s.entries.length > 0;
  useEffect(() => {
    if (inMemory) return;
    void invoke<Entry[]>("transcript_read", { projectId, conversation: thread })
      .then(setSaved)
      .catch(() => {});
  }, [inMemory, projectId, thread]);
  const entries = inMemory ? s.entries : saved;
  /** Une conversation à montrer : à gauche, et le compte rendu passe à droite. */
  const talking = running || entries.length > 0;
  /**
   * **Un cadrage à arbitrer**, qu'il ait conclu ou qu'il doute.
   *
   * Un doute fait passer en `bloquee` (`task_set_framing`), et la fiche ne
   * connaissait que `cadrage` : plus de cadrage affiché, plus de champ, plus
   * de bouton — la tâche ne pouvait plus que se fermer. `started` vide la
   * distingue d'une exécution arrêtée sur une question, qui, elle, se relance.
   */
  const framing =
    task.state === "cadrage" ||
    (task.state === "bloquee" && !!task.grasp && !task.started);
  const canFollow = followable(task.state);
  const report = !!task.result || !!task.notes || task.checks.length > 0 ||
    (task.state === "a_valider" && !task.result) || !!task.commit;

  /**
   * Ce qu'un **but** porte en plus d'une tâche.
   *
   * La colonne n'existe que s'il y a quelque chose dedans : une retouche n'a
   * ni but, ni décisions, ni frontière, et lui ouvrir une colonne vide serait
   * lui donner un poids qu'elle n'a pas.
   */
  const aside = !!task.goal || !!task.decisions || task.frontier.length > 0;

  // En bas à l'ouverture et à chaque entrée : ce qu'on vient lire est la fin.
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [entries.length, talking]);

  /**
   * La frontière part **telle qu'on la veut**, en entier.
   *
   * Sans attendre le disque : au bout il n'y a qu'une écriture de fichier, pas
   * un arbitrage — charte §7, l'écran change au geste. Le rechargement de la
   * liste rendra la même chose une fraction de seconde plus tard.
   */
  const setFrontier = (next: string[]) => {
    void api.setFrontier(projectId, task.id, next).catch(() => {});
  };

  /**
   * Les remarques déjà posées sur ce but.
   *
   * Relues à l'ouverture et après chaque ajout : elles vivent dans le fichier
   * du projet, pas dans la tâche, et une autre fenêtre peut en écrire.
   */
  const [mine, setMine] = useState<Capture[]>([]);
  const reload = useCallback(() => {
    void invoke<Capture[]>("captures_list", { projectId })
      .then((all) => setMine(all.filter((c) => c.task === task.id)))
      .catch(() => {});
  }, [projectId, task.id]);
  useEffect(reload, [reload]);

  /** L'horodatage fait l'identité d'une capture : on n'en pose pas deux dans
   *  la même seconde, et il reste lisible dans le fichier. */
  const drop = async (stamp: string) => {
    await invoke("capture_delete", { projectId, stamp }).catch(() => {});
    reload();
  };

  /** Capturer ne coûte rien : une ligne, Entrée, c'est écrit. */
  const jotDown = async (text: string) => {
    await invoke("capture_create", {
      projectId,
      capture: { text, url: "", service: "", task: task.id },
      stamp: new Date().toLocaleString("fr-FR", {
        dateStyle: "short",
        timeStyle: "short",
      }),
    }).catch(() => {});
    reload();
  };

  const intervene = () => {
    const text = composer.current?.read().text.trim() ?? "";
    if (!text) return;
    if (!running) {
      if (!(framing || canFollow) || busy) return;
      composer.current?.clear();
      setSteer("");
      // Répondre à un cadrage, c'est recadrer : rien n'a encore été écrit, et
      // l'exécution ne part qu'à la validation.
      if (framing) onReframe(text);
      else onFollow(text);
      return;
    }
    composer.current?.clear();
    setSteer("");
    // `steer`, not `prompt`: the field promised to join the running turn, and
    // it actually queued a second turn behind it. See `agent_steer`.
    //
    // **Et dans le fil de la tâche**, comme l'affichage au-dessus. Ce champ
    // partait sur `MAIN` : ce qu'on écrivait pour orienter une tâche atterrissait
    // dans la conversation principale, sous les yeux de personne. Pire que
    // l'écran muet — là, un message allait quelque part.
    void streamOf(thread).steer(text).catch(() => {});
  };

  const reportParts = (
    <>
    {/* The three movements of the report, and they don't resemble each
        other: one says what happened, another warns, the third asks for a
        gesture. Three natures of information, three treatments — a stack of
        identical paragraphs forces you to read everything to know which is
        which. */}
    {task.result && (
      <section {...cn("part", "done")}>
        <h3 {...cn("partHead")}>
          <Check size={12} strokeWidth={2.5} />
          {t("taskDetail.done")}
        </h3>
        {/* Markdown: the agent writes lists, paths, `code`. Rendered as
            plain text, all of that became a slab. */}
        <div {...cn("prose")}>
          <Markdown projectId={projectId} images>{task.result}</Markdown>
        </div>
      </section>
    )}

    {/* **Une validation sans compte rendu, et on dit pourquoi.**

        `a_valider` s'écrit normalement avec le rapport de l'agent, d'un
        seul geste. Sans rapport, la tâche a été amenée là autrement — le
        plus souvent par la réconciliation d'ouverture, qui ramasse ce qui
        était resté `en_cours` sans que rien ne tourne. La section vide
        laissait l'humain devant un écran qui ne disait rien de ce qu'il
        devait faire ; §7 veut qu'un état changé annonce ce qu'il attend.

        Dérivé, jamais stocké : l'absence de compte rendu est le fait
        lui-même, et une phrase écrite dans le fichier aurait vieilli à la
        première fois qu'on le remplit. */}
    {task.state === "a_valider" && !task.result && (
      <section {...cn("part", "flag")}>
        <h3 {...cn("partHead")}>
          <CircleDashed size={12} strokeWidth={2.25} />
          {t("taskDetail.noReport")}
        </h3>
        <div {...cn("prose")}>{t("taskDetail.noReportWhy")}</div>
      </section>
    )}

    {task.notes && (
      <section {...cn("part", "flag")}>
        <h3 {...cn("partHead")}>
          <Flag size={12} strokeWidth={2.25} />
          {t("taskDetail.seen")}
        </h3>
        <div {...cn("prose")}>
          <Markdown projectId={projectId}>{task.notes}</Markdown>
        </div>
      </section>
    )}

    {task.checks.length > 0 && (
      <section {...cn("part", "todo")}>
        <h3 {...cn("partHead")}>
          <ListChecks size={12} strokeWidth={2} />
          {t("taskDetail.toCheck")}
          {remaining > 0 && (
            <span {...cn("left")}>{t("taskDetail.left", { count: remaining })}</span>
          )}
        </h3>
        <ul {...cn("checks")}>
          {task.checks.map((c, i) => (
            <li key={i}>
              <label {...cn("check", { done: c.done })}>
                <input
                  type="checkbox"
                  checked={c.done}
                  onChange={(e) => onToggle(i, e.target.checked)}
                />
                <span>{c.text}</span>
              </label>
            </li>
          ))}
        </ul>
      </section>
    )}

        {task.commit && (
          <div {...cn("commit")}>
            <GitCommitHorizontal size={13} strokeWidth={1.75} />
            {t("taskDetail.closedBy")} <code>{task.commit}</code>
          </div>
        )}
    </>
  );

  return (
    <Modal
      title={task.title}
      subtitle={t("taskDetail.updated", { when: task.updated })}
      onClose={onClose}
      wide={aside || (talking && report)}
      fill
      inline={inline}
    >
      {/* Deux colonnes, et la coupure n'est pas décorative : **à gauche le
          travail, à droite ce qui l'encadre.** La demande, les sous-tâches, ce
          qui tourne et ce qui en est sorti se lisent dans l'ordre du temps. Le
          but, les décisions et la frontière, eux, ne bougent pas pendant qu'on
          travaille — on y revient, on ne les parcourt pas.

          Chaque colonne défile chez elle (`fill` sur la modale) : déplier une
          section à droite ne doit pas décaler ce qu'on lisait à gauche. */}
      <div {...cn("TaskDetail")}>
        <div {...cn("split")}>
          <div {...cn("main")}>
            {/* **D'où vient cette tâche.** En tête, avant la demande, parce
                que c'est le contexte dans lequel elle se lit — et discret,
                parce que c'est un renvoi et pas une section.

                Dans la colonne de gauche et pas dans l'aside : l'aside
                n'apparaît que pour un but, et une origine latérale arrive
                justement sur des tâches ordinaires. Elle y serait invisible
                là où elle sert.

                Cliquable, et c'est tout l'écart avec l'existant : citer
                l'identifiant dans la prose, on savait déjà faire — personne
                ne le suivait. */}
            {origin && (
              <button {...cn("origin")} onClick={() => onOpen(origin.id)}>
                <CornerUpLeft size={12} strokeWidth={1.75} />
                <span {...cn("originLabel")}>{t("taskDetail.born")}</span>
                <span {...cn("kidName")}>{origin.title}</span>
              </button>
            )}

            {/* Dans la conversation, la demande est son premier message : la
                redire au-dessus la ferait lire deux fois. */}
            {!talking && task.request !== task.title && (
              <section>
                <h3 {...cn("section")}>{t("taskDetail.request")}</h3>
                {/* La demande est du texte que tu as tapé, pas du markdown —
                    d'où `Said` et non `Markdown` : les mêmes captures que dans
                    le fil, montrées de la même façon, au même endroit de la
                    phrase. Sans lui on lisait le chemin en toutes lettres. */}
                <Said text={task.request} className={cn("body").className} />
              </section>
            )}

            {/* Les sous-tâches : l'état du **travail**, pas un sommaire.
                Cliquables — c'est de là qu'on ouvre la suivante, et sans ça il
                fallait refermer pour retourner au tableau. */}
            {kids.length > 0 && (
              <section>
                <h3 {...cn("section")}>{t("taskDetail.subtasks")}</h3>
                <ul {...cn("kids")}>
                  {kids.map((k) => (
                    <li key={k.id}>
                      <button {...cn("kid")} onClick={() => onOpen(k.id)}>
                        <span {...cn("kidDot", { [k.state]: true })} />
                        <span {...cn("kidName")}>{k.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Le lien lu dans l'autre sens. **Même forme que les sous-tâches
                mais pas la même liste**, et les confondre serait le pire
                contresens : une sous-tâche est un morceau de ce travail, une
                tâche née d'ici est un travail à part entière qu'on a trouvé
                en chemin. Elle ne compte pas dans la progression, elle ne se
                ferme pas avec celle-ci, et supprimer celle-ci ne l'emporte
                pas. */}
            {births.length > 0 && (
              <section>
                <h3 {...cn("section")}>{t("taskDetail.births")}</h3>
                <ul {...cn("kids")}>
                  {births.map((b) => (
                    <li key={b.id}>
                      <button {...cn("kid")} onClick={() => onOpen(b.id)}>
                        <span {...cn("kidDot", { [b.state]: true })} />
                        <span {...cn("kidName")}>{b.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

        {/* **Le cadrage : cinq lignes à arbitrer avant qu'une seule ne soit
            écrite.** C'est le seul écran que la charte autorise à être soigné —
            c'est là que l'humain apporte quelque chose, donc c'est là que va le
            soin.

            Il n'apparaît que dans cet état. Ailleurs ce serait un compte rendu
            de plus, et un compte rendu dit ce qui **a été** fait quand celui-ci
            dit ce qui **va** l'être. */}
        {framing && (
          <section {...cn("framing")}>
            <h3 {...cn("framingHead")}>
              <Glasses size={13} strokeWidth={1.75} />
              {t("taskDetail.framing")}
            </h3>

            <div {...cn("said")}>{task.grasp}</div>

            {task.touch.length > 0 && (
              <div {...cn("field")}>
                <span {...cn("fieldName")}>{t("taskDetail.touch")}</span>
                <ul {...cn("files")}>
                  {task.touch.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            )}

            {task.proof && (
              <div {...cn("field")}>
                <span {...cn("fieldName")}>{t("taskDetail.proof")}</span>
                <span>{task.proof}</span>
              </div>
            )}

            {task.unsure && (
              <div {...cn("field")}>
                <span {...cn("fieldName")}>{t("taskDetail.unsure")}</span>
                <span>{task.unsure}</span>
              </div>
            )}

            {/* Corriger en une phrase plutôt que rejeter : on ne renvoie pas
                quelqu'un à zéro pour un mot de travers. Seulement sans fil :
                avec un fil, c'est le champ du bas qui recadre, et deux champs
                pour la même chose feraient chercher lequel est le bon. */}
            {!talking && (
            <div {...cn("steer")}>
              <textarea
                value={fix}
                placeholder={t("taskDetail.fixHint")}
                onChange={(e) => setFix(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.shiftKey) return;
                  e.preventDefault();
                  if (!fix.trim()) return;
                  onReframe(fix.trim());
                  setFix("");
                }}
              />
              <button
                {...cn(":btn", ":sm")}
                disabled={!fix.trim()}
                onClick={() => {
                  onReframe(fix.trim());
                  setFix("");
                }}
              >
                {t("taskDetail.reframe")}
              </button>
            </div>
            )}
          </section>
        )}

        {/* **La conversation de la tâche, et on peut y écrire.** Toute
            l'idée d'une tâche est un fil qu'on affine : pendant qu'elle
            tourne, le message rejoint le tour ; rendue, il la relance sur le
            même fil — l'agent se souvient, le compte rendu à droite est
            remplacé par le suivant. */}
        {talking && (
          <section {...cn("talk")}>
            <div {...cn("live")} ref={scroller}>
              {entries.length === 0 ? (
                <p {...cn("waiting")}>{t("taskDetail.starting")}</p>
              ) : (
                <Stream
                  entries={entries}
                  conversation={thread}
                  projectId={projectId}
                  // Le fil entier : seul ce que le flux a perdu par le haut
                  // décale les rangs. Relu du disque, rien n'a été perdu.
                  from={inMemory ? s.dropped : 0}
                  live={running}
                  since={s.busySince}
                />
              )}
            </div>

            {(running || framing || canFollow) && (
              <div {...cn("steer")}>
                {/* L'éditeur des conversations, pour qu'une image collée s'y
                    pose — un `textarea` ne reçoit que du texte. */}
                <div {...cn("field")}>
                  <Composer
                    handle={composer}
                    initial={null}
                    placeholder={t(
                      running
                        ? "taskDetail.steer"
                        : framing
                          ? "taskDetail.answer"
                          : "taskDetail.follow"
                    )}
                    onText={setSteer}
                    onSend={intervene}
                    onKey={() => false}
                    onFiles={onFiles}
                    onBlob={async () => ""}
                    onLeave={() => {}}
                    blobAt={NEVER_BLOB}
                  />
                </div>
                <button
                  {...cn(":btn", ":sm", ":primary")}
                  disabled={!steer.trim() || (!running && busy)}
                  title={!running && busy ? t("workspace.taskRunning") : undefined}
                  onClick={intervene}
                >
                  <Send size={13} strokeWidth={1.75} />
                </button>
              </div>
            )}
          </section>
        )}

        {!talking && reportParts}

          </div>

          {/* Pas de bouton pour la replier. Elle n'apparaît que quand il y a
              quelque chose dedans — la cacher demanderait de savoir qu'elle
              existe, et ce qu'on cache est ce qu'on oublie. */}
          {(aside || (talking && report)) && (
            <div {...cn("aside")}>
              {talking && reportParts}
              {/* Trois panneaux de même forme, ouverts par défaut.
                  `<details>` plutôt qu'un état à nous : le repli est une chose
                  que le navigateur sait faire, au clavier comme à la souris, et
                  c'est déjà l'idiome du déroulé pour les pensées et les
                  commandes. Douze choses ne se reconnaissent d'un coup d'œil
                  que si elles se ressemblent d'un écran à l'autre. */}
              {task.goal && (
                <Panel
                  label={t("taskDetail.goal")}
                  icon={<Target size={13} strokeWidth={1.75} />}
                >
                  <div {...cn("prose")}>
                    <Markdown projectId={projectId}>{task.goal}</Markdown>
                  </div>
                </Panel>
              )}

              {task.decisions && (
                <Panel
                  label={t("taskDetail.decisions")}
                  icon={<Gavel size={13} strokeWidth={1.75} />}
                >
                  <div {...cn("prose")}>
                    <Markdown projectId={projectId}>{task.decisions}</Markdown>
                  </div>
                </Panel>
              )}

              {/* **Cette liste appartient à l'agent.** C'est ce qu'il déclare
                  ne pas avoir couvert en cadrant — tes remarques à toi ont leur
                  panneau en dessous. Les mêler serait pire qu'inélégant :
                  `task_set_frontier` réécrit la liste en entier, donc le jour
                  où il en sort ce qu'il vient de découper, il envoie la sienne
                  et les tiennes disparaissent sans un mot.

                  Tu peux en retirer — machine propose, humain élague — mais tu
                  n'y écris pas. Des puces et pas des cases : un élément en sort
                  en **devenant une tâche**, pas en se rayant. */}
              {/* **Seulement sur un but**, et la condition est neuve : depuis
                  que les décisions ne leur sont plus réservées, une retouche
                  peut ouvrir cette colonne pour un seul arbitrage. Elle y
                  trouvait un « Ce qui reste, sans tâche » vide — un compte de
                  progression proposé à une chose qui n'en a pas. */}
              {(!!task.goal || task.frontier.length > 0) && (
              <Panel
                label={t("taskDetail.frontier")}
                icon={<CircleDashed size={13} strokeWidth={1.75} />}
              >
                <ul {...cn("frontier")}>
                  {task.frontier.map((item, i) => (
                    <li key={i}>
                      <span>{item}</span>
                      <button
                        {...cn("drop")}
                        title={t("common.remove")}
                        onClick={() => setFrontier(task.frontier.filter((_, j) => j !== i))}
                      >
                        <X size={11} strokeWidth={2.5} />
                      </button>
                    </li>
                  ))}
                </ul>

              </Panel>
              )}

              {/* Tes remarques. **Des captures**, pas un champ de plus sur la
                  tâche : la charte a déjà l'objet — « capturer ne coûte rien »,
                  une observation qui devient du travail. Elles restent comptées
                  avec les autres du projet, parce qu'être rattachée à un but dit
                  *où* elles appartiennent, pas qu'elles sont traitées. */}
              <Panel
                label={t("taskDetail.remarks")}
                icon={<MessageSquarePlus size={13} strokeWidth={1.75} />}
              >
                {mine.length > 0 && (
                  <ul {...cn("remarks")}>
                    {mine.map((c) => (
                      <Remark
                        key={c.stamp}
                        at={c.stamp}
                        text={c.text}
                        onDrop={() => void drop(c.stamp)}
                      />
                    ))}
                  </ul>
                )}

                <input
                  {...cn("add")}
                  value={jot}
                  placeholder={t("taskDetail.jot")}
                  onChange={(e) => setJot(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    const text = jot.trim();
                    if (!text) return;
                    setJot("");
                    void jotDown(text);
                  }}
                />
              </Panel>
            </div>
          )}
        </div>

        {/* Fermer à gauche, engager à droite — et l'ordre du balisage compte
            autant que `space-between` : c'est lui qui décide de la tabulation
            et de ce qu'un lecteur d'écran annonce en premier. */}
        <div {...cn("actions")}>
          <div {...cn("leave")}>
            <button {...cn(":btn", ":ghost")} onClick={onClose}>
              {t("common.close")}
            </button>
            {onTab && (
              <button {...cn(":btn", ":ghost")} onClick={onTab}>
                <PanelTop size={13} strokeWidth={1.75} />
                {t("taskDetail.openTab")}
              </button>
            )}
          </div>

          {task.state === "en_attente" && !live && (
            <button {...cn(":btn", ":primary")} disabled={busy} onClick={onRun}>
              <Play size={13} strokeWidth={1.75} />
              {t("services.run")}
            </button>
          )}
          {framing && !live && (
            <button {...cn(":btn", ":primary")} disabled={busy} onClick={onApprove}>
              <Check size={13} strokeWidth={2} />
              {t("taskDetail.approve")}
            </button>
          )}
          {task.state === "a_valider" && (
            <button
              {...cn(":btn", ":primary")}
              onClick={onDone}
              title={
                remaining > 0
                  ? t("taskDetail.notTicked", { count: remaining })
                  : undefined
              }
            >
              <Check size={13} strokeWidth={2} />
              {t("commit.closeOut")}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
