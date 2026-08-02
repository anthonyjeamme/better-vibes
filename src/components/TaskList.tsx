import { ListTodo } from "lucide-react";
import getClassName from "../lib/classname";
import StatusDot, { type Status } from "./StatusDot";
import type { Task } from "../tasks";
import styles from "./TaskList.module.scss";

const cn = getClassName(styles);

/** Ce qu'un état veut dire d'un coup d'œil, et dans quel ordre il presse. */
const STATES: Record<Task["state"], [rank: number, dot: Status, label: string]> =
  {
    // « À discuter » d'abord : c'est le seul état où quelqu'un attend une
    // réponse de toi pour pouvoir continuer.
    bloquee: [0, "err", "à discuter"],
    a_valider: [1, "wait", "à valider"],
    en_cours: [2, "wait", "en cours"],
    en_attente: [3, "off", "en attente"],
    echouee: [4, "err", "échouée"],
    terminee: [5, "on", "terminée"],
  };

const isClosed = (t: Task) => t.state === "terminee" || t.state === "echouee";

/** Le jour d'un horodatage `2026-08-01T14:32:05`. */
const day = (stamp: string) => stamp.slice(0, 10);

/**
 * Les tâches, une ligne chacune.
 *
 * **Une liste, pas un tableau de bord.** Pas de compteur, pas de total : la
 * charte §4 interdit de mesurer l'activité, et un nombre de tâches en est une.
 * Ce qu'on montre, ce sont des *choses* — et on peut aller les ouvrir.
 *
 * Les closes du jour restent en bas, estompées. C'est littéralement le journal
 * du jour de la charte : « le journal n'est pas une vue séparée, c'est le bas
 * de la liste ». Une case cochée ne procure rien ; voir ce qui est sorti de la
 * liste, si. Celles des jours d'avant ne sont plus là — elles ont déjà été vues.
 */
export default function TaskList({
  tasks,
  onOpen,
}: {
  tasks: Task[];
  onOpen: (id: string) => void;
}) {
  const today = day(new Date().toISOString());

  // Les sous-tâches ne sont pas des lignes : leur avancement est porté par leur
  // parent, sinon une seule refonte remplirait la colonne à elle seule.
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

  const progress = (t: Task) => {
    const kids = tasks.filter((k) => k.parent === t.id);
    if (kids.length === 0) return null;
    const ok = kids.filter(
      (k) => k.state === "terminee" || k.state === "a_valider"
    ).length;
    return `${ok}/${kids.length}`;
  };

  const line = (t: Task, closed = false) => {
    const [, dot, label] = STATES[t.state];
    const n = progress(t);
    return (
      <button
        key={t.id}
        {...cn("task", { closed })}
        title={`${label}${n ? ` · ${n}` : ""}`}
        onClick={() => onOpen(t.id)}
      >
        <StatusDot status={dot} />
        <span {...cn("title")}>{t.title}</span>
        {n && <span {...cn("progress")}>{n}</span>}
      </button>
    );
  };

  return (
    <div {...cn(":panel", "TaskList")}>
      <div {...cn(":panel-title")}>
        <ListTodo size={12} strokeWidth={1.75} />
        Tâches
      </div>

      {open.length === 0 && done.length === 0 && (
        <p {...cn(":panel-note")}>Rien en cours.</p>
      )}

      <div {...cn("lines")}>
        {open.map((t) => line(t))}
        {/* Ce qui est sorti de la liste aujourd'hui, en dessous et estompé. */}
        {done.length > 0 && <div {...cn("sep")} />}
        {done.map((t) => line(t, true))}
      </div>
    </div>
  );
}
