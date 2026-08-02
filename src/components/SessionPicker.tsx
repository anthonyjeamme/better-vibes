import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MessageSquarePlus, NotebookPen, RotateCcw, Trash2 } from "lucide-react";
import ContextMenu from "./ContextMenu";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import styles from "./SessionPicker.module.scss";

const cn = getClassName(styles);

export interface PastSession {
  id: string;
  started: string;
  title: string;
  preview: string;
  size: number;
  /** `cli` = opened in the terminal, `sdk` = opened from better-vibes. */
  origin: string;
  /**
   * `conversation`, `work`, or empty when the thread doesn't come from us.
   *
   * A `work` thread — task resolution, a session, titling — has no
   * interlocutor: we don't offer it for resuming.
   */
  kind: string;
}

/**
 * The thread's weight.
 *
 * It's the marker that tells a big work session from a two-message exchange —
 * and the one you use yourself to recognise them in `claude --resume`.
 */
function weight(bytes: number) {
  if (bytes > 1_000_000) return `${Math.round(bytes / 1_000_000)} Mo`;
  if (bytes > 1000) return `${Math.round(bytes / 1000)} Ko`;
  return `${bytes} o`;
}

/** “3 h ago”, rather than a date to decode. */
function ago(stamp: string) {
  const t = Number(stamp);
  if (!Number.isFinite(t)) return "";
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 2) return translate("time.justNow");
  if (min < 60) return translate("time.minutes", { n: min });
  const h = Math.round(min / 60);
  if (h < 24) return translate("time.hours", { n: h });
  const d = Math.round(h / 24);
  return d === 1 ? translate("time.yesterday") : translate("time.days", { n: d });
}

/**
 * What a fresh tab shows, until you've chosen.
 *
 * **In the frame, not in a modal**: the tab already exists, it's simply
 * waiting to know what to open. Nothing is blocked while the list is read —
 * the other conversations carry on, and this one already offers to start over
 * before it has even finished looking.
 */
export default function SessionPicker({
  projectId,
  onFresh,
  onNotes,
  onResume,
}: {
  projectId: string;
  onFresh: () => void;
  /** This tab will carry the project's scratch pad, not an agent. */
  onNotes: () => void;
  onResume: (session: PastSession) => void;
}) {
  const t = useT();
  const [past, setPast] = useState<PastSession[] | null>(null);
  const [all, setAll] = useState(false);

  useEffect(() => {
    void invoke<PastSession[]>("sessions_list", { projectId })
      .then(setPast)
      .catch(() => setPast([]));
  }, [projectId]);

  /**
   * Deleting a session, for good.
   *
   * We remove the row straight away rather than re-read the list: it's slow to
   * build, and the effect must be immediate. If the deletion fails, the row
   * comes back on the next display — the disk stays the truth.
   */
  const remove = (id: string) => {
    setPast((l) => (l ?? []).filter((s) => s.id !== id));
    void invoke("session_delete", { projectId, sessionId: id }).catch(() => {});
  };

  // What we show, and what we hold back. An execution thread stays reachable —
  // it sometimes holds the trace you're after — but it doesn't impose itself.
  const work = (past ?? []).filter((s) => s.kind === "work");
  const shown = all ? (past ?? []) : (past ?? []).filter((s) => s.kind !== "work");

  return (
    <div {...cn("SessionPicker")}>
      <div {...cn("choices")}>
        <button {...cn("fresh")} onClick={onFresh}>
          <MessageSquarePlus size={15} strokeWidth={1.75} />
          {t("conversation.fresh")}
        </button>

        {/* Notes aren't a conversation, but they open in the same place: a tab
            is a place of work, not necessarily a thread. They then inherit
            everything tabs already know how to do — reorder, split, keep their
            place across a restart. */}
        <button {...cn("fresh", "notes")} onClick={onNotes}>
          <NotebookPen size={15} strokeWidth={1.75} />
          {t("conversation.notes")}
        </button>
      </div>

      <h3 {...cn("section")}>
        <RotateCcw size={12} strokeWidth={1.75} />
        {t("conversation.resume")}
      </h3>

      {past === null && <p {...cn("hint")}>{t("usage.reading")}</p>}

      {past !== null && shown.length === 0 && (
        <p {...cn("hint")}>{t("session.noEarlier")}</p>
      )}

      {shown.length > 0 && (
        <div {...cn("list")}>
          {shown.map((s) => (
            <ContextMenu
              key={s.id}
              options={[
                {
                  label: t("session.delete"),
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
                  {/* `claude --resume` only shows terminal sessions: without
                      this marker the two lists look like they contradict
                      each other. */}
                  {s.origin === "cli" && (
                    <span {...cn("tag")}>{t("usage.kindTerminal")}</span>
                  )}
                  {s.kind === "work" && (
                    <span {...cn("tag")}>{t("usage.kindWork")}</span>
                  )}
                </span>
              </button>
            </ContextMenu>
          ))}
        </div>
      )}

      {work.length > 0 && (
        <button {...cn("more")} onClick={() => setAll((v) => !v)}>
          {all
            ? t("session.hideWork")
            : t("session.showWork", { count: work.length })}
        </button>
      )}
    </div>
  );
}
