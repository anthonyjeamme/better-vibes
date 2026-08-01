import {
  Bug,
  CircleCheck,
  CircleDot,
  Clock,
  MessageCircleQuestion,
  Play,
  Sparkles,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import getClassName from "../lib/classname";
import type { Task, TaskState } from "../tasks";
import styles from "./TaskCard.module.scss";

const cn = getClassName(styles);

const LABEL: Record<TaskState, string> = {
  en_attente: "en attente",
  en_cours: "en cours",
  a_valider: "to approve",
  terminee: "done",
  echouee: "failed",
  bloquee: "to discuss",
};

/**
 * Une couleur stable par domaine, tirée de son nom.
 *
 * Une étiquette de plus à **lire** ne vaut pas grand-chose ; une couleur qu'on
 * reconnaît **sans** lire rend douze cartes déchiffrables d'un coup d'œil
 * (charte §7). Dérivée du nom plutôt que déclarée : rien à configurer, rien à
 * tenir à jour, et le même domaine porte la même teinte partout — y compris
 * dans un projet dont on n'a jamais vu le `domains.json`.
 *
 * Teinte seule : la saturation et la clarté restent basses et fixes, pour que
 * cinq étiquettes côte à côte n'aient pas l'air d'un jeu de cartes.
 */
function tint(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return {
    color: `hsl(${h} 42% 72%)`,
    background: `hsl(${h} 30% 18%)`,
    borderColor: `hsl(${h} 28% 30%)`,
  };
}

/**
 * La nature, en icône seule.
 *
 * Muette exprès : la carte porte déjà un état, des zones et un titre, et une
 * quatrième chose à **lire** la rendrait illisible. L'icône se reconnaît sans
 * mot, et le survol donne le nom pour qui hésite.
 */
function NatureIcon({ nature }: { nature: string }) {
  const p = { size: 12, strokeWidth: 1.75 };
  switch (nature) {
    case "bug":
      return <Bug {...p} />;
    case "feature":
      return <Sparkles {...p} />;
    case "chore":
      return <Wrench {...p} />;
    default:
      return null;
  }
}

function StateIcon({ state }: { state: TaskState }) {
  const size = 13;
  const w = 1.75;
  switch (state) {
    case "en_cours":
      return <CircleDot size={size} strokeWidth={w} />;
    case "a_valider":
      return <TriangleAlert size={size} strokeWidth={w} />;
    case "terminee":
      return <CircleCheck size={size} strokeWidth={w} />;
    case "echouee":
      return <TriangleAlert size={size} strokeWidth={w} />;
    case "bloquee":
      return <MessageCircleQuestion size={size} strokeWidth={w} />;
    default:
      return <Clock size={size} strokeWidth={w} />;
  }
}

export default function TaskCard({
  task,
  subtasks = [],
  onOpen,
  onRun,
  busy,
  progress,
}: {
  task: Task;
  /**
   * Ses sous-tâches, s'il y en a.
   *
   * Elles ne sont **pas** des cartes — un lot de six retouches deviendrait sept
   * lignes à suivre, c'est-à-dire le déversement de plan qu'on s'interdit. Mais
   * un compte seul (« 3 sur 7 ») ne dit pas *laquelle* coince, et c'est
   * justement ce qu'on vient chercher. Elles vivent donc **dans** la carte, une
   * ligne chacune, en petit.
   */
  subtasks?: Task[];
  onOpen: () => void;
  onRun: () => void;
  /** Une tâche tourne déjà : on ne propose pas d'en lancer une autre. */
  busy: boolean;
  /**
   * « 3 sur 7 » quand la tâche a des sous-tâches. **Déduit de ce qui est clos,
   * jamais auto-déclaré** — c'est une orientation, pas un score.
   */
  progress?: string | null;
}) {
  const remaining = task.checks.filter((c) => !c.done).length;

  return (
    <article {...cn("TaskCard", { state: task.state })} onClick={onOpen}>
      <div {...cn("head")}>
        <span {...cn("state", { state: task.state })}>
          <StateIcon state={task.state} />
          {LABEL[task.state]}
        </span>

        {task.nature && (
          <span {...cn("nature")} title={task.nature}>
            <NatureIcon nature={task.nature} />
          </span>
        )}

        {progress && <span {...cn("progress")}>{progress}</span>}

        {task.state === "en_attente" && (
          <button
            {...cn(":icon")}
            title={busy ? "A task is already running" : "Run"}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onRun();
            }}
          >
            <Play size={13} strokeWidth={1.75} />
          </button>
        )}
      </div>

      {/* `?? []` et pas par excès de prudence : une tâche écrite avant ce
          champ, ou un binaire pas encore recompilé, ne l'envoient pas — et une
          carte qui plante emporterait tout l'écran. */}
      {(task.domain ?? []).length > 0 && (
        <div {...cn("domains")}>
          {/* Au-delà de deux, la ligne ne se lit plus — et c'est de toute
              façon le signe d'une tâche à scinder, pour de bonnes raisons
              cette fois. On montre les deux premières et un compte. */}
          {task.domain.slice(0, 2).map((d) => (
            <span key={d} {...cn("domain")} style={tint(d)}>
              {d}
            </span>
          ))}
          {task.domain.length > 2 && (
            <span {...cn("domain", "more")}>+{task.domain.length - 2}</span>
          )}
        </div>
      )}

      <div {...cn("title")}>{task.title}</div>

      {subtasks.length > 0 && (
        <div {...cn("kids")}>
          {/* Six suffisent à voir où ça bloque ; au-delà, la carte devient la
              liste qu'elle était censée résumer. */}
          {subtasks.slice(0, 6).map((k) => (
            <div key={k.id} {...cn("kid", { state: k.state })}>
              <span {...cn("kidIcon")}>
                <StateIcon state={k.state} />
              </span>
              <span {...cn("kidTitle")}>{k.title}</span>
            </div>
          ))}
          {subtasks.length > 6 && (
            <div {...cn("kid", "kidMore")}>
              +{subtasks.length - 6} de plus
            </div>
          )}
        </div>
      )}

      {task.state === "a_valider" && task.checks.length > 0 && (
        <div {...cn("checks")}>
          {remaining > 0
            ? `${remaining} check${remaining > 1 ? "s" : ""} left`
            : "tout est coché"}
        </div>
      )}
    </article>
  );
}
