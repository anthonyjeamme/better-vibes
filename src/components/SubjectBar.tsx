import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChevronDown, ChevronRight, Compass } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { subscribe } from "../lib/subscribe";
import { openTask } from "../store/openTask";
import { tasks as api, type Task } from "../tasks";
import type { Subject } from "../store/subjects";
import StateIcon from "./TaskStateIcon";
import styles from "./SubjectBar.module.scss";

const cn = getClassName(styles);

const isClosed = (t: Task) =>
  t.state === "terminee" || t.state === "echouee" || t.state === "annulee";

/**
 * Le cap de ce fil, au-dessus du fil.
 *
 * **Ce n'est pas une fonctionnalité neuve, c'est une asymétrie qu'on
 * supprime.** `situation.rs` construit déjà ce bloc — le cap, le cadrage, ce
 * qui est ouvert dessus, ce qui est déjà passé — et l'envoie à l'agent à chaque
 * tour. L'humain, lui, n'avait qu'une boussole de onze pixels sur l'onglet et
 * une infobulle. On regarde le même tableau ou on ne le regarde pas.
 *
 * **Elle ne répète pas ce qui est déjà à l'écran.** Ouvrir un sujet ouvre son
 * fil, et ce fil porte le nom du sujet sur son onglet : la barre écrivait donc
 * ce nom une seconde fois, à deux centimètres du premier, pour ne rien
 * apprendre. Elle montre à la place la première ligne du cadrage — le seul
 * texte du sujet que rien d'autre ne donne — et ne redonne le nom que s'il
 * diffère du titre de l'onglet, ce qui arrive dès qu'on renomme le fil.
 *
 * **Une ligne, et on déplie.** La colonne d'un fil empile déjà la permission,
 * le refus de démarrage, le contexte froid, les commandes longues, le plan, les
 * sous-agents et la question de l'agent : quatre lignes de plus en permanence,
 * dans trois colonnes, et le fil commencerait à mi-hauteur. Repliée, la barre
 * dit ce qu'on suit et où ça en est ; dépliée, elle donne le cadrage et les
 * tâches. Même geste que le bandeau des commandes longues, qui replie déjà.
 *
 * **En tête du fil, pas flottante.** La barre « ce que tu lis » flotte parce
 * qu'elle répond à « qu'est-ce que je suis en train de lire », qui change au
 * défilement. Celle-ci répond à « qu'est-ce que je fais », qui ne bouge pas.
 *
 * Elle n'existe que si le fil suit un sujet : un fil libre n'a pas de cap, et
 * une barre vide qui dit « aucun » serait une ligne de plus pour rien.
 */
export default function SubjectBar({
  projectId,
  subject,
  title,
}: {
  projectId: string;
  subject: Subject;
  /** Le titre de l'onglet, pour ne pas réécrire dessous ce qui est dessus. */
  title: string;
}) {
  const t = useT();
  const [list, setList] = useState<Task[]>([]);
  /** Repliée d'entrée : voir plus haut, la place est ce qui se paie ici. */
  const [unfolded, setUnfolded] = useState(false);

  /* Sa propre lecture du fichier des tâches, plutôt qu'une liste descendue
     depuis l'atelier : ce composant vit dans un onglet, et l'onglet ne connaît
     que sa conversation. Le fichier est minuscule et l'atelier le relit déjà
     sur le même signal — ce qu'on paie, c'est une lecture par fil **qui suit un
     cap**, et il y en a peu. */
  const reload = useCallback(() => {
    void api
      .list(projectId)
      .then(setList)
      .catch(() => {});
  }, [projectId]);

  useEffect(reload, [reload]);
  useEffect(() => subscribe(listen("tasks://changed", reload)), [reload]);

  /* Les sous-tâches comptent, contrairement au tableau qui les range sous leur
     mère. C'est délibéré : `situation.rs` ne les écarte pas non plus, et deux
     décomptes différents du même cap — un pour l'agent, un pour l'humain —
     rouvriraient exactement l'écart que cette barre existe pour fermer. */
  const mine = list.filter((k) => k.subject === subject.id);
  const open = mine.filter((k) => !isClosed(k));
  /* **Toutes les fermées, pas les trois dernières.** `situation.rs` en garde
     trois, et il a raison : là-bas chaque ligne se paie en contexte. Ici la
     liste défile, et un décompte qui annonce « 8 faites » au-dessus de trois
     lignes serait un mensonge que rien à l'écran ne rattrape. `tasks_list` rend
     les tâches par date de retouche décroissante, donc les dernières fermées
     sont en tête de leur groupe. */
  const closed = mine.filter(isClosed);

  /* Deux segments indépendants, chacun avec son singulier. Une seule clé
     « {n} ouvertes · {m} faites » aurait demandé quatre formulations pour
     couvrir les deux pluriels, et aurait affiché « 1 ouvertes ». */
  const tally = [
    open.length &&
      t(open.length === 1 ? "subjects.openOne" : "subjects.open", {
        n: open.length,
      }),
    closed.length &&
      t(closed.length === 1 ? "subjects.doneOne" : "subjects.done", {
        n: closed.length,
      }),
  ]
    .filter(Boolean)
    .join(" · ");

  const scope = subject.scope.trim();
  /* La première ligne qui dit quelque chose. Un cadrage s'écrit en prose et
     commence par ce qu'il couvre : sa première ligne est donc son résumé, sans
     qu'on ait à en fabriquer un. */
  const lead = scope.split("\n").find((l) => l.trim())?.trim() ?? "";
  /* Le nom est déjà sur l'onglet : on ne le redonne que s'il a cessé d'y être.
     La casse ne compte pas — « Les sujets » et « les sujets » sont le même mot
     écrit deux fois, et c'est la redite qu'on retire, pas la différence. */
  const echoed =
    title.trim().toLowerCase() === subject.name.trim().toLowerCase();

  return (
    <div {...cn("SubjectBar")}>
      <button
        {...cn("head", { on: unfolded })}
        title={t("subjects.barHint")}
        onClick={() => setUnfolded(!unfolded)}
      >
        {/* La même boussole que sur l'onglet et dans le panneau : c'est elle qui
            relie les trois surfaces, et elle ne coûte rien à répéter. */}
        <Compass size={12} strokeWidth={1.75} {...cn("mark")} />
        {!echoed && <span {...cn("name")}>{subject.name}</span>}
        {/* Le cadrage en une ligne, ou le fait qu'il n'y en ait pas — et ce
            manque-là vaut d'être dit : c'est le texte qui part à l'agent à
            chaque tour, et personne ne s'aperçoit qu'il est vide. */}
        <span {...cn("lead", { bare: !lead })}>
          {lead || t("subjects.barBare")}
        </span>
        {tally && <span {...cn("tally")}>{tally}</span>}
        {unfolded ? (
          <ChevronDown size={12} strokeWidth={2} {...cn("chev")} />
        ) : (
          <ChevronRight size={12} strokeWidth={2} {...cn("chev")} />
        )}
      </button>

      {unfolded && (
        <div {...cn("more")}>
          {/* Le cadrage tel qu'il part dans la situation, sans retouche : c'est
              le texte que l'agent lit, et le relire ici est la seule façon de
              s'apercevoir qu'il a vieilli. */}
          <p {...cn("scope", { bare: !scope })}>
            {scope || t("subjects.noScope")}
          </p>

          {mine.length === 0 ? (
            <p {...cn("scope", "bare")}>{t("subjects.nothingYet")}</p>
          ) : (
            /* Rien n'est coupé : la liste défile plutôt que de s'arrêter en
               silence à la huitième. Un cap qui porte vingt tâches ouvertes est
               une information, pas un débordement à cacher. */
            <div {...cn("list")}>
              {[...open, ...closed].map((k) => (
                <button
                  key={k.id}
                  {...cn("task", { closed: isClosed(k) })}
                  onClick={() => openTask(k.id)}
                  title={k.title}
                >
                  <StateIcon state={k.state} size={12} />
                  <span {...cn("title")}>{k.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
