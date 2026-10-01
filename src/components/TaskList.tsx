import { FastForward, ListTodo, Plus } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import ContextMenu from "./ContextMenu";
import StateIcon from "./TaskStateIcon";
import { taskMenu } from "./taskMenu";
import { queueKey, type Task } from "../tasks";
import styles from "./TaskList.module.scss";

const cn = getClassName(styles);

/**
 * Ce qu'un état vaut ici : son rang dans la liste, et le mot qu'on lit au
 * survol.
 *
 * **La pastille en est sortie.** Elle rangeait `cadrage`, `a_valider` et
 * `en_cours` sous le même `wait` — un point ambre qui pulse — donc trois états
 * indiscernables, dont deux qui réclament l'humain pour des raisons
 * différentes et un qui ne lui demande rien du tout. La forme le dit
 * maintenant, et `StatusDot` reste ce qu'il est : le vocabulaire de ce qui a un
 * cycle de vie, les services d'abord.
 */
const STATES: Record<Task["state"], [rank: number, key: string]> = {
  // “To discuss” first: it's the only state where someone is waiting for an
  // answer from you to be able to carry on.
  bloquee: [0, "tasks.toDiscuss"],
  cadrage: [1, "tasks.toFrame"],
  a_valider: [2, "tasks.toCheck"],
  en_cours: [3, "tasks.running"],
  en_attente: [4, "tasks.waiting"],
  interrompue: [5, "tasks.interrupted"],
  echouee: [6, "tasks.failed"],
  terminee: [7, "tasks.done"],
  annulee: [8, "tasks.cancelled"],
};

const isClosed = (t: Task) =>
  t.state === "terminee" || t.state === "echouee" || t.state === "annulee";

/** The day of a `2026-08-01T14:32:05` timestamp. */
const day = (stamp: string) => stamp.slice(0, 10);

/**
 * The tasks, one line each.
 *
 * **A list, not a dashboard.** No counter, no total: charter §4 forbids
 * measuring activity, and a number of tasks is one. What we show are *things* —
 * and you can go and open them.
 *
 * The day's closed ones stay at the bottom, faded. It's literally the charter's
 * day journal: “the journal isn't a separate view, it's the bottom of the
 * list”. A ticked box gives nothing; seeing what left the list does. Those from
 * earlier days are gone — they have already been seen.
 */
export default function TaskList({
  tasks,
  onOpen,
  onRun,
  onNature,
  onDelete,
  busy,
  queue = false,
  onQueue,
  held,
  live,
  onCreate,
}: {
  tasks: Task[];
  onOpen: (id: string) => void;
  /**
   * Les mêmes gestes que sur une carte, et **pour la même raison**.
   *
   * Ce panneau est la seule vue des tâches en mode conversation : sans eux, il
   * faudrait revenir à l'atelier pour lancer ce qu'on vient de décider en
   * écrivant. Ils vivent dans `Workspace`, qui tient la liste et sait ce qui
   * tourne — voir `taskMenu` pour ce que le menu en fait.
   */
  onRun: (task: Task) => void;
  onNature: (task: Task, nature: string) => void;
  onDelete: (task: Task) => void;
  /** Plus une place libre : on ne propose pas d'en lancer une de plus. */
  busy: boolean;
  /** La file enchaîne-t-elle les tâches en attente ? */
  queue?: boolean;
  /** Absent quand la file ne se commande pas d'ici. */
  onQueue?: () => void;
  /**
   * La zone qui retient cette tâche, ou `null` si rien ne la retient.
   *
   * **L'ordonnanceur ne réordonne jamais en silence.** Une tâche en attente
   * sautée parce que sa zone est occupée ressemble trait pour trait à une
   * tâche que la file a oubliée — et on va chercher pourquoi la file est
   * cassée alors qu'elle fait exactement son travail. Le nom de la zone
   * répond avant qu'on ait eu le temps de se poser la question.
   *
   * Passée depuis `Workspace`, qui seul sait ce qui tourne. Absente quand la
   * vue n'a pas cette connaissance — le panneau en mode conversation.
   */
  held?: (task: Task) => string | null;
  /**
   * Un agent la tient-il ? En cadrage, la tâche reste `en_attente` sur le
   * disque : sans ça la ligne dirait « en attente » d'une tâche qu'on lit, et
   * le menu proposerait de la lancer. Absent : on s'en tient à l'état.
   */
  live?: (task: Task) => boolean;
  /**
   * Ouvrir la saisie d'une nouvelle tâche.
   *
   * **Le geste avait un bouton, et il était sur le tableau.** Le tableau parti,
   * il ne restait que `Ctrl+K` — un raccourci qu'on ne trouve pas en regardant
   * l'écran. Le titre du panneau est le seul endroit qui parle des tâches en
   * général plutôt que d'une ligne, donc c'est là qu'il vit.
   */
  onCreate?: () => void;
}) {
  const t = useT();
  const today = day(new Date().toISOString());

  // Subtasks aren't lines: their progress is carried by their parent, or one
  // single overhaul would fill the column on its own.
  const top = tasks.filter((t) => !t.parent);
  const open = top
    .filter((t) => !isClosed(t))
    .sort(
      (a, b) =>
        STATES[a.state][0] - STATES[b.state][0] ||
        b.updated.localeCompare(a.updated)
    );
  const done = top
    .filter((t) => isClosed(t) && day(t.updated) === today)
    .sort((a, b) => b.updated.localeCompare(a.updated));
  /** Ce qu'il resterait à enchaîner. Zéro : la file n'a rien à proposer. */
  const waiting = top.filter((k) => k.state === "en_attente").length;
  /* Le bouton n'a pas de texte ici — donc cette phrase est tout ce qu'on peut
     en lire, au survol comme au lecteur d'écran. Les deux la même : elle porte
     déjà l'état et le compte. */
  const queueSays = t(queueKey(queue, waiting), { n: String(waiting) });

  /**
   * L'avancement d'un but — et ce qui l'empêche de mentir.
   *
   * `3/7` est **dérivé** des enfants fermés, jamais auto-déclaré : la charte
   * l'exige. Mais une progression dérivée ne dit la vérité **que si la liste
   * est complète**. S'il reste des choses sans tâche, `3/7` n'est pas une
   * mesure, c'est une illusion de fin — et elle trompe au pire moment, celui
   * où l'on croit arriver.
   *
   * Donc le reste s'affiche à côté. Ce sont toujours des **choses**, jamais un
   * score : §4 interdit de mesurer la personne, pas de décrire l'état du
   * travail.
   */
  // `goal` et non `t` : `t` est le traducteur dans cette portée, et le
  // paramètre le masquait — le compilateur l'a dit, un humain ne l'aurait pas vu.
  const progress = (goal: Task) => {
    const kids = tasks.filter((k) => k.parent === goal.id);
    const left = goal.frontier?.length ?? 0;
    if (kids.length === 0 && left === 0) return null;

    const ok = kids.filter(
      (k) => k.state === "terminee" || k.state === "a_valider"
    ).length;
    const done = kids.length > 0 ? `${ok}/${kids.length}` : "";
    const open = left > 0 ? t("tasks.noTaskYet", { n: String(left) }) : "";
    return [done, open].filter(Boolean).join(" · ");
  };

  const line = (task: Task, closed = false) => {
    const busyNow = live?.(task) ?? false;
    // Lue comme l'onglet d'enchaînement : un cadrage se montre en cours.
    const state = busyNow ? "en_cours" : task.state;
    const [, key] = STATES[state];
    const n = progress(task);
    return (
      /* Le même menu que sur une carte, construit au même endroit : un clic
         droit ne doit pas donner autre chose selon la surface. L'enveloppe est
         en `display: contents`, elle ne s'intercale donc pas dans la colonne. */
      <ContextMenu
        key={task.id}
        options={taskMenu({
          task,
          busy,
          live: busyNow,
          onOpen: () => onOpen(task.id),
          onRun: () => onRun(task),
          onNature: (nature) => onNature(task, nature),
          // Jamais sous un agent en train d'y écrire — la même règle que sur
          // une carte, et c'est l'absence de l'entrée qui la dit.
          onDelete:
            state === "en_cours" ? undefined : () => onDelete(task),
        })}
      >
        <button
          {...cn("task", { closed })}
          title={`${t(key)}${n ? ` · ${n}` : ""}`}
          onClick={() => onOpen(task.id)}
        >
          {/* La couleur dit si ça te réclame quelque chose, la forme dit quoi
              — voir `TaskStateIcon`. Le titre reste la seule chose à lire. */}
          <span {...cn("state", { state })}>
            <StateIcon state={state} size={12} />
          </span>
          <span {...cn("title")}>{task.title}</span>
          {n && <span {...cn("progress")}>{n}</span>}
          {/* Seulement sur ce qui attend : sur une tâche qui tourne, la zone
              qu'elle tient n'apprend rien — elle est déjà partie. */}
          {state === "en_attente" && held?.(task) && (
            <span {...cn("held")} title={t("tasks.heldBy", { zone: held(task)! })}>
              {held(task)}
            </span>
          )}
        </button>
      </ContextMenu>
    );
  };

  return (
    <div {...cn(":panel", "TaskList")}>
      <div {...cn(":panel-title", "head")}>
        <ListTodo size={12} strokeWidth={1.75} />
        {t("tasks.title")}
        {/* La file se commande depuis le titre : elle ne vise aucune ligne en
            particulier, elle décide de ce qui se passe après la ligne en cours.
            Toujours visible, y compris sans rien en attente : c'est la position
            par défaut du projet, et elle doit pouvoir se lire — et se baisser —
            avant que la première tâche arrive. Le même mot que sur le tableau,
            au même compte, sinon le bouton dirait autre chose selon la surface. */}
        {onQueue && (
          <button
            {...cn("queue", { on: queue })}
            aria-label={queueSays}
            title={queueSays}
            onClick={onQueue}
          >
            <FastForward size={12} strokeWidth={1.75} />
          </button>
        )}
        {onCreate && (
          <button
            {...cn("add")}
            aria-label={t("workspace.newTask")}
            title={`${t("workspace.newTask")} · Ctrl+K`}
            onClick={onCreate}
          >
            <Plus size={13} strokeWidth={2} />
          </button>
        )}
      </div>

      {open.length === 0 && done.length === 0 && (
        <p {...cn(":panel-note")}>{t("tasks.none")}</p>
      )}

      <div {...cn("lines")}>
        {open.map((t) => line(t))}
        {/* What left the list today, below and faded. */}
        {done.length > 0 && <div {...cn("sep")} />}
        {done.map((t) => line(t, true))}
      </div>
    </div>
  );
}
