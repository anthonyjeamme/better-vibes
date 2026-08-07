import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Compass, Plus, Trash2, SquarePen } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { useContextMenu } from "./ContextMenu";
import { openSubject } from "../store/openSubject";
import { subjectsChanged, type Subject } from "../store/subjects";
import styles from "./Subjects.module.scss";

const cn = getClassName(styles);

/**
 * Ce dont on parle, sur la durée.
 *
 * L'échelle qui manquait entre le domaine — qui dure autant que le projet — et
 * la tâche, qui se termine en quelques heures. « L'éditeur de HUD » n'est ni
 * l'un ni l'autre : trop précis pour être un lieu du projet, trop long pour
 * être une tâche.
 *
 * **Un sujet ne fait qu'une chose ici : donner un cap à un fil.** Pas de
 * documentation attachée, pas de tâches rattachées, pas de ressources — tout
 * ça se broderait autour, et tout ça suppose qu'un sujet tienne plus d'une
 * semaine. On ne le sait pas encore, et une catégorie qu'on entretient à la
 * main sans s'en servir coûte plus qu'elle ne rend.
 */
export default function Subjects({ projectId }: { projectId: string }) {
  const t = useT();
  const [list, setList] = useState<Subject[]>([]);
  /** Le sujet dont on est en train d'écrire le cadrage. Vide = aucun. */
  const [editing, setEditing] = useState("");
  const [adding, setAdding] = useState(false);

  const reload = useCallback(() => {
    void invoke<Subject[]>("subjects_list", { projectId })
      .then(setList)
      .catch(() => setList([]));
  }, [projectId]);

  useEffect(reload, [reload]);

  const create = (name: string) => {
    const clean = name.trim();
    setAdding(false);
    if (!clean) return;
    // L'identifiant est tiré ici, comme pour les onglets : la ligne apparaît au
    // moment du clic, et le fichier ne fait que confirmer ce qui est à l'écran.
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    setList((l) => [...l, { id, name: clean, scope: "" }]);
    setEditing(id);
    void invoke<Subject[]>("subject_create", { projectId, id, name: clean })
      .then((l) => {
        setList(l);
        subjectsChanged();
      })
      .catch(reload);
  };

  const settle = (next: Subject[]) => {
    setEditing("");
    if (next.length) setList(next);
    else reload();
    subjectsChanged();
  };

  return (
    <div {...cn(":panel", "Subjects")}>
      <div {...cn(":panel-title", "head")}>
        <Compass size={12} strokeWidth={1.75} />
        {t("subjects.title")}
        <button
          {...cn("add")}
          aria-label={t("subjects.add")}
          title={t("subjects.add")}
          onClick={() => setAdding(true)}
        >
          <Plus size={13} strokeWidth={2} />
        </button>
      </div>

      {list.length === 0 && !adding && (
        <p {...cn("empty")}>{t("subjects.empty")}</p>
      )}

      {list.map((s) => (
        <Row
          key={s.id}
          projectId={projectId}
          subject={s}
          open={editing === s.id}
          onEdit={() => setEditing(editing === s.id ? "" : s.id)}
          onDone={settle}
        />
      ))}

      {adding && <Fresh onDone={create} />}
    </div>
  );
}

/** La ligne d'ajout : un champ qui part dès qu'on le quitte ou qu'on valide. */
function Fresh({ onDone }: { onDone: (name: string) => void }) {
  const t = useT();
  const [name, setName] = useState("");
  return (
    <input
      {...cn("fresh")}
      autoFocus
      spellCheck={false}
      maxLength={60}
      placeholder={t("subjects.namePlaceholder")}
      value={name}
      onChange={(e) => setName(e.target.value)}
      onBlur={() => onDone(name)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onDone(name);
        if (e.key === "Escape") onDone("");
      }}
    />
  );
}

function Row({
  projectId,
  subject,
  open,
  onEdit,
  onDone,
}: {
  projectId: string;
  subject: Subject;
  open: boolean;
  onEdit: () => void;
  onDone: (next: Subject[]) => void;
}) {
  const t = useT();
  const [name, setName] = useState(subject.name);
  const [scope, setScope] = useState(subject.scope);
  const box = useRef<HTMLTextAreaElement>(null);

  // Rouvert sur un autre sujet, le formulaire doit montrer celui-là. Sans ça,
  // les champs gardent ce qu'on avait chargé au premier montage.
  useEffect(() => {
    setName(subject.name);
    setScope(subject.scope);
  }, [subject.id, subject.name, subject.scope]);

  useEffect(() => {
    if (open) box.current?.focus();
  }, [open]);

  const write = () =>
    void invoke<Subject[]>("subject_write", {
      projectId,
      id: subject.id,
      name: name.trim() || subject.name,
      scope,
    })
      .then(onDone)
      .catch(() => onDone([]));

  const remove = () =>
    void invoke<Subject[]>("subject_remove", { projectId, id: subject.id })
      .then(onDone)
      .catch(() => onDone([]));

  const menu = useContextMenu([
    {
      label: t("subjects.edit"),
      icon: <SquarePen size={13} strokeWidth={1.75} />,
      onSelect: onEdit,
    },
    "separator",
    {
      label: t("common.delete"),
      icon: <Trash2 size={13} strokeWidth={1.75} />,
      danger: true,
      onSelect: remove,
    },
  ]);

  return (
    <div {...cn("item")}>
      <div {...cn("row")} onContextMenu={menu.open}>
        {/* La même boussole que sur l'onglet d'un fil qui suit ce sujet. Redite
            avec le titre du panneau, qui la porte déjà : c'est elle qui relie
            une ligne d'ici à un onglet là-haut, et ce lien-là ne se devine pas
            depuis le titre. */}
        <Compass {...cn("mark")} size={11} strokeWidth={1.75} />
        {/* Cliquer ouvre le fil du sujet. C'est le geste courant — bien plus que
            l'édition, qui est dans le menu contextuel avec la suppression. */}
        <button
          {...cn("name")}
          title={subject.scope || t("subjects.noScope")}
          onClick={() => openSubject(subject.id, subject.name)}
        >
          {subject.name}
        </button>
        {/* Un cap vide n'est pas une erreur — le nom seul cadre déjà — mais il
            cadre moins bien, et on ne peut pas le deviner en regardant la
            ligne. Le point le dit sans occuper de place. */}
        {!subject.scope.trim() && <span {...cn("bare")} title={t("subjects.noScope")} />}
      </div>

      {open && (
        <div {...cn("editor")}>
          <input
            spellCheck={false}
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            ref={box}
            rows={4}
            spellCheck={false}
            placeholder={t("subjects.scopePlaceholder")}
            value={scope}
            onChange={(e) => setScope(e.target.value)}
          />
          <div {...cn("actions")}>
            <button {...cn(":btn", ":sm", ":primary")} onClick={write}>
              {t("common.done")}
            </button>
          </div>
        </div>
      )}
      {menu.portal}
    </div>
  );
}
