import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CheckCheck, RotateCcw, Send, X } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { act, stakeOf, useChain } from "../store/chain";
import { openTask } from "../store/openTask";
import type { Task, TaskState } from "../tasks";
import StateIcon from "./TaskStateIcon";
import Composer, { type ComposerHandle } from "./composer/Composer";
import { NEVER_BLOB, writeAttachments } from "../lib/attachments";
import styles from "./Chain.module.scss";

const cn = getClassName(styles);

/** Le mot d'un état — les mêmes que la liste des tâches. */
const SAYS: Record<TaskState, string> = {
  bloquee: "tasks.toDiscuss",
  cadrage: "tasks.toFrame",
  a_valider: "tasks.toCheck",
  en_cours: "tasks.running",
  en_attente: "tasks.waiting",
  interrompue: "tasks.interrupted",
  echouee: "tasks.failed",
  terminee: "tasks.done",
  annulee: "tasks.cancelled",
};

/** Ce qu'on peut encore arrêter : rien n'est rendu, ou rien n'est parti. */
const stoppable = (s: TaskState) =>
  s === "en_attente" || s === "en_cours" || s === "cadrage";

/** Ce qu'on peut remettre en file. Un rendu ou une question ne se relance pas
 *  d'ici : ils attendent d'être lus. */
const retriable = (s: TaskState) =>
  s === "annulee" || s === "interrompue" || s === "echouee";

/** Un horodatage `2026-09-23T14:32:05`, lu en heure locale — celle qu'on écrit. */
const at = (stamp: string) => new Date(stamp).getTime();

/** `45 s`, `3 min 05`, `1 h 12`. */
function span(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")}`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
}

/**
 * **Ce qu'une tâche a duré, ou dure.** Rien tant qu'elle n'est pas partie.
 *
 * Depuis `started` : le passage en `en_cours`. Finie, jusqu'à `updated` — qui
 * bouge encore de quelques secondes au commit, ce qui ne change rien à ce
 * qu'on lit.
 */
function duration(task: Task, now: number) {
  if (!task.started) return "";
  if (task.state === "en_cours") return span(now - at(task.started));
  if (task.state === "en_attente" || task.state === "cadrage") return "";
  return span(at(task.updated) - at(task.started));
}

/**
 * **Un onglet d'enchaînement : on écrit, ça part, on regarde la liste.**
 *
 * Chaque envoi devient une tâche ordinaire, marquée de cet onglet (`chain`) —
 * elle est donc aussi dans l'atelier, avec tout ce qu'il sait faire. L'onglet
 * ne montre que les siennes, dans l'ordre où on les a envoyées, qui est aussi
 * l'ordre où elles partent.
 *
 * Rien n'est lancé d'ici. La file, les créneaux, le commit de chaque tâche :
 * tout ça est à l'atelier, qui l'a déjà — l'onglet ne fait que demander. Voir
 * `store/chain`.
 */
export default function Chain({ id, projectId }: { id: string; projectId: string }) {
  const t = useT();
  const view = useChain();
  /** Le texte, pour savoir s'il y a quelque chose à envoyer. Ce qui part est
   *  relu dans l'éditeur : c'est lui qui sait où sont les images. */
  const [draft, setDraft] = useState("");
  const composer = useRef<ComposerHandle>(null);
  const [confirm, setConfirm] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const mine = view.tasks
    // Une tâche close a quitté l'onglet : on l'a lue, validée, c'est fini. Elle
    // reste au journal du jour, en bas de la liste des tâches.
    .filter((k) => k.chain === id && k.state !== "terminee")
    .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
  const stake = stakeOf(view, id);
  const delivered = mine.filter((k) => k.state === "a_valider").length;
  const ticking = mine.some((k) => k.state === "en_cours");

  // Une seconde, et seulement tant que quelque chose tourne : une horloge qui
  // redessine une liste immobile ne dit rien.
  useEffect(() => {
    if (!ticking) return;
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [ticking]);

  useEffect(() => composer.current?.focus(), []);

  /**
   * **Une image collée devient un fichier du projet**, nommée à l'endroit du
   * curseur — la même route que dans une conversation. La demande garde son
   * chemin, et l'agent lit le disque.
   */
  const onFiles = useCallback(
    (files: File[]) => writeAttachments(projectId, files),
    [projectId]
  );

  const send = () => {
    const said = composer.current?.read() ?? { text: "", used: [] };
    const text = said.text.trim();
    if (!text || !act) return;
    // Le titre est la première ligne qui dit quelque chose **sans les images** :
    // une capture collée en tête ferait d'un chemin le nom de la tâche.
    const bare = said.used.reduce((acc, p) => acc.split(p).join(""), text);
    const title = bare.split("\n").map((l) => l.trim()).find(Boolean);
    composer.current?.clear();
    setDraft("");
    void act.send(id, text, confirm, title && title !== text ? title : undefined);
  };

  return (
    <div {...cn("Chain")}>
      <div {...cn("compose")}>
        <div {...cn("draft")}>
          <Composer
            handle={composer}
            initial={null}
            placeholder={t("chain.placeholder")}
            onText={setDraft}
            onSend={send}
            onKey={() => false}
            onFiles={onFiles}
            onBlob={async () => ""}
            onLeave={() => {}}
            blobAt={NEVER_BLOB}
          />
        </div>
        <div {...cn("bar")}>
          {/* Choisi à l'envoi, tâche par tâche : une même file mélange ce qu'on
              sait déjà faire et ce qu'on veut voir cadré avant. */}
          <div {...cn("modes")} role="radiogroup">
            <button
              {...cn("mode", { on: !confirm })}
              role="radio"
              aria-checked={!confirm}
              title={t("chain.directHint")}
              onClick={() => setConfirm(false)}
            >
              {t("chain.direct")}
            </button>
            <button
              {...cn("mode", { on: confirm })}
              role="radio"
              aria-checked={confirm}
              title={t("chain.confirmHint")}
              onClick={() => setConfirm(true)}
            >
              {t("chain.confirm")}
            </button>
          </div>
          {(stake.running > 0 || stake.waiting > 0) && (
            <span {...cn("stake")}>
              {t("chain.stake", {
                running: String(stake.running),
                waiting: String(stake.waiting),
              })}
            </span>
          )}
          <button
            {...cn(":btn", ":primary", ":sm", "send")}
            disabled={!draft.trim() || !act}
            onClick={send}
          >
            <Send size={12} strokeWidth={1.75} />
            {t("chain.send")}
          </button>
        </div>
      </div>

      {/* La file s'arrête sur un échec — c'est la règle de l'atelier, et elle
          vaut ici aussi : la suite tournerait sur un arbre cassé. Dit
          seulement quand quelque chose de cet onglet attend derrière. */}
      {!view.queue && mine.some((k) => k.state === "en_attente") && (
        <div {...cn("stopped")}>
          <span>{t("chain.stopped")}</span>
          <button {...cn(":btn", ":sm")} onClick={() => act?.resume()}>
            {t("chain.restart")}
          </button>
        </div>
      )}

      {/* Seulement quand il y a du rendu à clore : un bouton qui ne fait
          rien encombre la liste. */}
      {delivered > 0 && act && (
        <div {...cn("head")}>
          <button
            {...cn(":btn", ":sm")}
            title={t("chain.closeAllHint")}
            onClick={() => void act?.closeAll(id)}
          >
            <CheckCheck size={12} strokeWidth={1.75} />
            {t("chain.closeAll")} ({delivered})
          </button>
        </div>
      )}

      <div {...cn("lines")}>
        {mine.length === 0 && <p {...cn("empty")}>{t("chain.empty")}</p>}
        {mine.map((task) => {
          const reading = view.framing.has(task.id);
          const took = duration(task, now);
          return (
            <div
              key={task.id}
              {...cn("task", { closed: task.state === "annulee" })}
              role="button"
              tabIndex={0}
              onClick={() => openTask(task.id)}
              onKeyDown={(e) => e.key === "Enter" && openTask(task.id)}
            >
              <span {...cn("state", { state: reading ? "en_cours" : task.state })}>
                <StateIcon state={reading ? "en_cours" : task.state} size={13} />
              </span>
              <span {...cn("title")}>{task.title}</span>
              <span {...cn("meta")}>
                {reading ? t("chain.framing") : t(SAYS[task.state])}
                {took && ` · ${took}`}
              </span>
              <span {...cn("actions")} onClick={(e) => e.stopPropagation()}>
                {task.state === "cadrage" && (
                  <button
                    {...cn(":icon")}
                    title={t("chain.approve")}
                    aria-label={t("chain.approve")}
                    onClick={() => act?.approve(task.id)}
                  >
                    <Check size={13} strokeWidth={1.75} />
                  </button>
                )}
                {(stoppable(task.state) || reading) && (
                  <button
                    {...cn(":icon", ":danger")}
                    title={t("chain.cancel")}
                    aria-label={t("chain.cancel")}
                    onClick={() => void act?.cancel(task.id)}
                  >
                    <X size={13} strokeWidth={1.75} />
                  </button>
                )}
                {retriable(task.state) && (
                  <button
                    {...cn(":icon")}
                    title={t("chain.retry")}
                    aria-label={t("chain.retry")}
                    onClick={() => void act?.retry(task.id)}
                  >
                    <RotateCcw size={13} strokeWidth={1.75} />
                  </button>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
