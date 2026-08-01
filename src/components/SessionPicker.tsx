import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MessageSquarePlus, NotebookPen, RotateCcw, Trash2 } from "lucide-react";
import ContextMenu from "./ContextMenu";
import getClassName from "../lib/classname";
import styles from "./SessionPicker.module.scss";

const cn = getClassName(styles);

export interface PastSession {
  id: string;
  started: string;
  title: string;
  preview: string;
  size: number;
  /** `cli` = ouverte au terminal, `sdk` = ouverte depuis better-vibes. */
  origin: string;
  /**
   * `conversation`, `work`, ou vide quand le fil ne vient pas de nous.
   *
   * Un fil de `work` — résolution de tâche, séance, titrage — n'a pas
   * d'interlocuteur : on ne le propose pas à la reprise.
   */
  kind: string;
}

/**
 * Le poids du fil.
 *
 * C'est le repère qui distingue une grosse session de travail d'un échange de
 * deux messages — et celui qu'on utilise soi-même pour les reconnaître dans
 * `claude --resume`.
 */
function weight(bytes: number) {
  if (bytes > 1_000_000) return `${Math.round(bytes / 1_000_000)} Mo`;
  if (bytes > 1000) return `${Math.round(bytes / 1000)} Ko`;
  return `${bytes} o`;
}

/** « il y a 3 h », plutôt qu'une date à décoder. */
function ago(stamp: string) {
  const t = Number(stamp);
  if (!Number.isFinite(t)) return "";
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d}d ago`;
}

/**
 * Ce qu'affiche un onglet neuf, tant qu'on n'a pas choisi.
 *
 * **Dans le cadre, pas dans une modale** : l'onglet existe déjà, il attend
 * simplement de savoir quoi ouvrir. Rien n'est bloqué pendant que la liste se
 * lit — les autres conversations continuent, et celle-ci propose déjà de
 * repartir de zéro avant même d'avoir fini de chercher.
 */
export default function SessionPicker({
  projectId,
  onFresh,
  onNotes,
  onResume,
}: {
  projectId: string;
  onFresh: () => void;
  /** Cet onglet portera le bloc-notes du projet, pas un agent. */
  onNotes: () => void;
  onResume: (session: PastSession) => void;
}) {
  const [past, setPast] = useState<PastSession[] | null>(null);
  const [all, setAll] = useState(false);

  useEffect(() => {
    void invoke<PastSession[]>("sessions_list", { projectId })
      .then(setPast)
      .catch(() => setPast([]));
  }, [projectId]);

  /**
   * Supprimer une session, pour de bon.
   *
   * On retire la ligne tout de suite plutôt que de relire la liste : elle est
   * longue à établir, et l'effet doit être immédiat. Si l'effacement échoue,
   * la ligne revient au prochain affichage — la vérité reste le disque.
   */
  const remove = (id: string) => {
    setPast((l) => (l ?? []).filter((s) => s.id !== id));
    void invoke("session_delete", { projectId, sessionId: id }).catch(() => {});
  };

  // Ce qu'on montre, et ce qu'on retient. Un fil d'execution reste accessible
  // — il a parfois la trace qu'on cherche — mais il ne s'impose pas.
  const work = (past ?? []).filter((s) => s.kind === "work");
  const shown = all ? (past ?? []) : (past ?? []).filter((s) => s.kind !== "work");

  return (
    <div {...cn("SessionPicker")}>
      <div {...cn("choices")}>
        <button {...cn("fresh")} onClick={onFresh}>
          <MessageSquarePlus size={15} strokeWidth={1.75} />
          New conversation
        </button>

        {/* Les notes ne sont pas une conversation, mais elles s'ouvrent au même
            endroit : un onglet est un lieu de travail, pas forcément un fil.
            Elles héritent alors de tout ce que les onglets savent déjà faire —
            réordonner, scinder, garder leur place au redémarrage. */}
        <button {...cn("fresh", "notes")} onClick={onNotes}>
          <NotebookPen size={15} strokeWidth={1.75} />
          Notes du projet
        </button>
      </div>

      <h3 {...cn("section")}>
        <RotateCcw size={12} strokeWidth={1.75} />
        Resume
      </h3>

      {past === null && <p {...cn("hint")}>Reading sessions…</p>}

      {past !== null && shown.length === 0 && (
        <p {...cn("hint")}>
          No earlier conversation in this folder.
        </p>
      )}

      {shown.length > 0 && (
        <div {...cn("list")}>
          {shown.map((s) => (
            <ContextMenu
              key={s.id}
              options={[
                {
                  label: "Delete this session",
                  icon: <Trash2 size={12} strokeWidth={1.75} />,
                  danger: true,
                  onSelect: () => remove(s.id),
                },
              ]}
            >
              <button {...cn("item")} onClick={() => onResume(s)}>
                <span {...cn("name")}>{s.title || s.preview}</span>
                {s.title && s.preview && (
                  <span {...cn("preview")}>{s.preview}</span>
                )}
                <span {...cn("meta")}>
                  {ago(s.started)} · {weight(s.size)}
                  {/* `claude --resume` ne montre que les sessions du terminal :
                      sans ce repère, les deux listes semblent se contredire. */}
                  {s.origin === "cli" && <span {...cn("tag")}>terminal</span>}
                  {s.kind === "work" && <span {...cn("tag")}>execution</span>}
                </span>
              </button>
            </ContextMenu>
          ))}
        </div>
      )}

      {work.length > 0 && (
        <button {...cn("more")} onClick={() => setAll((v) => !v)}>
          {all
            ? "Hide execution threads"
            : `Show execution threads too (${work.length})`}
        </button>
      )}
    </div>
  );
}
