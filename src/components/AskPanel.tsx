import { useEffect, useRef, useState } from "react";
import { MessageCircleQuestion, Send } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { stream, useAgentStream } from "../store/agentStream";
import Stream from "./Stream";
import styles from "./AskPanel.module.scss";

const cn = getClassName(styles);

/**
 * Asking a question **about what you're looking at**.
 *
 * The context goes out with the question automatically — a diff, a log, a
 * commit. Same idea as capturing from a preview: what you're looking at
 * doesn't have to be re-explained.
 *
 * A shared component: a service log, a commit, a diff are all questioned the
 * same way.
 */
export default function AskPanel({
  projectId,
  context,
  what,
  placeholder,
}: {
  projectId: string;
  /** The text attached to the question. Truncated by the caller if needed. */
  context: string;
  /** What we're looking at, in one line — the context's header. */
  what: string;
  placeholder?: string;
}) {
  const t = useT();
  const s = useAgentStream();
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState(false);
  const [start, setStart] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [s.entries.length]);

  const ask = async () => {
    const text = q.trim();
    if (!text) return;
    setQ("");
    setAsked(true);
    setStart(s.entries.length);
    await stream.start(projectId).catch(() => {});
    void stream
      .prompt(
        `${text}\n\n---\nContexte — ${what} :\n\n\`\`\`\n${context}\n\`\`\``,
        { echoText: text }
      )
      .catch(() => {});
  };

  const answer = asked ? s.entries.slice(start) : [];

  return (
    <div {...cn("AskPanel")}>
      {answer.length > 0 && (
        <div {...cn("answer")} ref={scroller}>
          <Stream entries={answer} projectId={projectId} />
        </div>
      )}

      <div {...cn("field")}>
        <MessageCircleQuestion size={14} strokeWidth={1.75} {...cn("icon")} />
        <textarea
          value={q}
          placeholder={placeholder ?? t("ask.placeholder")}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        <button
          {...cn(":btn", ":sm", ":primary")}
          disabled={!q.trim() || s.status === "starting"}
          onClick={() => void ask()}
        >
          <Send size={13} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
}
