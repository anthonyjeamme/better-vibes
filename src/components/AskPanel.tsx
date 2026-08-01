import { useEffect, useRef, useState } from "react";
import { MessageCircleQuestion, Send } from "lucide-react";
import getClassName from "../lib/classname";
import { stream, useAcpStream } from "../store/acpStream";
import Stream from "./Stream";
import styles from "./AskPanel.module.scss";

const cn = getClassName(styles);

/**
 * Poser une question **sur ce qu'on est en train de regarder**.
 *
 * Le contexte part automatiquement avec la question — un diff, un log, un
 * commit. C'est la même idée que la capture depuis un aperçu : ce qu'on
 * observe n'a pas à être réexpliqué.
 *
 * Composant partagé : un log de service, un commit, un diff s'interrogent tous
 * de la même façon.
 */
export default function AskPanel({
  projectId,
  context,
  what,
  placeholder = "Ask about what you're looking at…",
}: {
  projectId: string;
  /** Le texte joint à la question. Tronqué si nécessaire par l'appelant. */
  context: string;
  /** Ce qu'on regarde, en une ligne — sert d'en-tête au contexte. */
  what: string;
  placeholder?: string;
}) {
  const s = useAcpStream();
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
          placeholder={placeholder}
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
