import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Inbox as InboxIcon, Send } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { draftOf, inbox, inboxThread, useInbox, type InboxItem } from "../store/inbox";
import { streamOf, useAgentStream, type Entry } from "../store/agentStream";
import { NEVER_BLOB, writeAttachments } from "../lib/attachments";
import Modal from "./Modal";
import { Markdown } from "./Markdown";
import Stream from "./Stream";
import Composer, { type ComposerHandle } from "./composer/Composer";
import styles from "./Inbox.module.scss";

const cn = getClassName(styles);

/**
 * **Ce que l'extérieur a envoyé à ce projet**, au-dessus des tâches.
 *
 * Une ligne par demande ; on l'ouvre, et c'est une conversation — comme une
 * tâche. La demande est posée dans le champ, pas envoyée : le texte vient
 * d'ailleurs, c'est toi qui le lances. Rien qui attend, rien de dessiné.
 *
 * Quand c'est réglé, on la clôt avec un mot pour l'expéditeur : c'est ce qu'il
 * relira.
 */
export default function Inbox({ projectId }: { projectId: string }) {
  const t = useT();
  const items = useInbox(projectId);
  const [openId, setOpenId] = useState<string | null>(null);

  if (!items.length) return null;
  const open = items.find((x) => x.id === openId) ?? null;

  return (
    <div {...cn(":panel", "Inbox")}>
      <div {...cn(":panel-title", "head")}>
        <InboxIcon size={12} strokeWidth={1.75} />
        {t("panels.inbox")}
      </div>
      {items.map((item) => (
        <button
          key={item.id}
          {...cn("item", { waiting: item.status === "pending" })}
          title={item.title}
          onClick={() => setOpenId(item.id)}
        >
          <span {...cn("title")}>{item.title}</span>
          <span {...cn("meta")}>
            {item.status === "pending" ? item.sender : t("inbox.running")}
          </span>
        </button>
      ))}
      {open && <Opened projectId={projectId} item={open} onClose={() => setOpenId(null)} />}
    </div>
  );
}

/**
 * Une demande ouverte : ce qu'on a reçu en tête, son fil en dessous, et de
 * quoi la clore.
 *
 * Le fil est le sien (`inboxThread`) : il survit à la fenêtre qu'on ferme, et
 * rouvrir la demande y ramène. Le premier envoi la fait passer « en cours ».
 */
function Opened({
  projectId,
  item,
  onClose,
}: {
  projectId: string;
  item: InboxItem;
  onClose: () => void;
}) {
  const t = useT();
  const thread = inboxThread(item.id);
  const s = useAgentStream(thread);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState("");
  const [word, setWord] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Le transcrit gardé, tant que ce fil n'a rien en mémoire : l'application a
  // pu redémarrer depuis la dernière fois qu'on a parlé de cette demande.
  const [saved, setSaved] = useState<Entry[] | null>(null);
  const inMemory = s.entries.length > 0;
  useEffect(() => {
    if (inMemory) return;
    void invoke<Entry[]>("transcript_read", { projectId, conversation: thread })
      .then(setSaved)
      .catch(() => setSaved([]));
  }, [inMemory, projectId, thread]);
  const entries = inMemory ? s.entries : (saved ?? []);
  const running = s.status === "busy";

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [entries.length]);

  const onFiles = useCallback(
    (files: File[]) => writeAttachments(projectId, files),
    [projectId]
  );

  const send = async () => {
    const text = composer.current?.read().text.trim() ?? "";
    if (!text) return;
    composer.current?.clear();
    setDraft("");
    setError("");
    try {
      const st = streamOf(thread);
      if (running) {
        await st.steer(text);
        return;
      }
      await st.start(projectId);
      if (item.status === "pending") await inbox.accepted(item.id);
      await st.prompt(text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const close = async (go: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await go();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toNotes = () =>
    close(async () => {
      await inbox.toNotes(projectId, item);
      await inbox.done(item.id);
    });

  const when = new Date(item.created_at).toLocaleString();
  // Le champ s'ouvre sur la demande tant que le fil est vide ; ensuite il est
  // à toi. On attend le transcrit relu : sinon un fil déjà commencé se verrait
  // reproposer la demande le temps d'un éclair.
  const ready = inMemory || saved !== null;
  const initial = entries.length === 0 ? draftOf(item) : null;

  return (
    <Modal
      title={item.title}
      subtitle={`${t("inbox.from", { sender: item.sender })} · ${when}`}
      onClose={onClose}
      wide
      fill
    >
      <div {...cn("opened")}>
        {item.body && (
          <div {...cn("body")}>
            <Markdown projectId={projectId}>{item.body}</Markdown>
          </div>
        )}

        <div {...cn("live")} ref={scroller}>
          {entries.length === 0 ? (
            <p {...cn("note")}>
              {t(item.kind === "capture" ? "inbox.toNotesHint" : "inbox.acceptHint")}
            </p>
          ) : (
            <Stream
              conversation={thread}
              entries={entries}
              projectId={projectId}
              from={inMemory ? s.dropped : 0}
              live={running}
              since={s.busySince}
            />
          )}
        </div>

        {ready && (
          <div {...cn("steer")}>
            <div {...cn("field")}>
              <Composer
                handle={composer}
                initial={initial}
                placeholder={t("inbox.placeholder")}
                onText={setDraft}
                onSend={() => void send()}
                onKey={() => false}
                onFiles={onFiles}
                onBlob={async () => ""}
                onLeave={() => {}}
                blobAt={NEVER_BLOB}
              />
            </div>
            <button
              {...cn(":btn", ":sm", ":primary")}
              disabled={!draft.trim() && !initial}
              onClick={() => void send()}
            >
              <Send size={13} strokeWidth={1.75} />
            </button>
          </div>
        )}

        <div {...cn("actions")}>
          {item.status === "pending" ? (
            <>
              {item.kind === "capture" && (
                <button {...cn(":btn", ":sm")} disabled={busy} onClick={() => void toNotes()}>
                  {t("inbox.toNotes")}
                </button>
              )}
              <button
                {...cn(":btn", ":sm")}
                disabled={busy}
                onClick={() => void close(() => inbox.rejected(item.id))}
              >
                {t("inbox.reject")}
              </button>
            </>
          ) : (
            <>
              <input
                {...cn("reply")}
                spellCheck={false}
                placeholder={t("inbox.replyPlaceholder", { sender: item.sender })}
                value={word}
                onChange={(e) => setWord(e.target.value)}
              />
              <button
                {...cn(":btn", ":sm")}
                disabled={busy}
                onClick={() => void close(() => inbox.rejected(item.id, word.trim()))}
              >
                {t("inbox.drop")}
              </button>
              <button
                {...cn(":btn", ":sm")}
                disabled={busy}
                onClick={() => void close(() => inbox.done(item.id, word.trim()))}
              >
                {t("inbox.answer")}
              </button>
            </>
          )}
        </div>

        {error && <p {...cn("error")}>{error}</p>}
      </div>
    </Modal>
  );
}
