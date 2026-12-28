import { useEffect, useRef, useState } from "react";
import { CircleStop, RotateCcw, Send, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { all, CLEAR, route } from "../lib/commands";
import { MAIN } from "../agentIpc";
import { streamOf, useAgentStream } from "../store/agentStream";
import Stream from "../components/Stream";
import Elicitation from "../components/Elicitation";
import styles from "./Conversation.module.scss";

const cn = getClassName(styles);

/**
 * What **this** surface knows how to do itself.
 *
 * No `/rename`: this thread has no tab, so no title to change. The list
 * differs from the columns', deliberately — what must not differ is the way
 * routing works, and that lives in `lib/commands`.
 */
const LOCAL = [CLEAR];

export default function Conversation({
  projectId,
  /**
   * Le fil montré. `main` par défaut — mais une tâche a le sien depuis qu'elles
   * ne partagent plus de contexte, et c'est celui-là qu'il faut regarder quand
   * on vient voir travailler l'agent. Voir `taskThread`.
   */
  thread = MAIN,
}: {
  projectId: string;
  thread?: string;
}) {
  const t = useT();
  const s = useAgentStream(thread);
  const api = streamOf(thread);
  const [input, setInput] = useState("");
  /** The command we refused to send, if there is one. */
  const [refused, setRefused] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.start(projectId).catch(() => {});
    // `api` est reconstruit à chaque rendu — c'est une façade sur une clé, pas
    // un objet à suivre. La clé, elle, décide vraiment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, thread]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [s.entries, s.permission, s.elicitation]);

  const send = () => {
    const text = input.trim();
    if (!text || s.status === "starting" || s.status === "dead") return;

    // This surface routed nothing: `/clear` went to the agent as text, while it
    // starts over in a column. The same apparent field, two behaviours — that's
    // the trap the shared rule closes.
    const where = route(text, LOCAL, s.commands);
    if (where.to === "local") {
      setInput("");
      setRefused(null);
      void api.clear();
      return;
    }
    // We keep the draft: you fix a word, you don't retype the sentence.
    if (where.to === "nowhere") {
      setRefused(where.name);
      return;
    }

    setInput("");
    setRefused(null);
    // During a turn, the message is steering: it slips in and stays marked as
    // such.
    void api
      .prompt(text, { steering: s.status === "busy", command: where.command })
      .catch(() => {});
  };

  return (
    <div {...cn("Conversation")}>
      <div {...cn("stream")} ref={scroller}>
        {s.status === "starting" && <p {...cn("meta")}>{t("conversation.starting")}</p>}

        {s.resumed && s.entries.length > 0 && (
          <p {...cn("meta")}>
            <RotateCcw size={11} strokeWidth={2} /> {t("conversation.resumed")}
          </p>
        )}

        {s.error && (
          <div {...cn("error")}>
            <TriangleAlert size={14} strokeWidth={1.75} />
            <span>{s.error}</span>
          </div>
        )}

        <Stream
          entries={s.entries}
          conversation={thread}
          projectId={projectId}
          from={s.dropped}
          live={s.inFlight > 0}
          since={s.busySince}
        />

        {s.permission && (
          <div {...cn("permission")}>
            <div {...cn("permissionTitle")}>
              {t("conversation.permission")}
              {s.permission.title ? ` · ${s.permission.title}` : ""}
            </div>
            <div {...cn("permissionActions")}>
              {s.permission.options.map((o) => (
                <button
                  key={o.optionId}
                  {...cn(
                    ":btn",
                    ":sm",
                    o.kind === "allow_once" || o.kind === "allow_always"
                      ? ":primary"
                      : undefined
                  )}
                  onClick={() => api.answerPermission(o.optionId)}
                >
                  {o.name}
                </button>
              ))}
              <button
                {...cn(":btn", ":sm", ":ghost")}
                onClick={() => api.answerPermission(null)}
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}

        {s.elicitation && (
          <Elicitation
            key={s.elicitation.requestId}
            request={s.elicitation}
            onAnswer={(action, content) => api.answerElicitation(action, content)}
          />
        )}
      </div>

      <div {...cn("bar")}>
        <span {...cn("statusDot", { status: s.status, failed: s.failed })} />
        <span>
          {s.status === "ready" && t("conversation.ready")}
          {s.status === "busy" && t("conversation.working")}
          {s.status === "starting" && t("conversation.startingShort")}
          {s.status === "dead" && t(s.failed ? "conversation.failed" : "conversation.dead")}
          {s.status === "idle" && "—"}
        </span>
        {s.usage.used !== undefined && s.usage.size ? (
          <span {...cn(":dim")}>
            {Math.round(s.usage.used / 1000)}k / {Math.round(s.usage.size / 1000)}k
            {s.usage.cacheRead
              ? ` · ${t("conversation.cached", { n: Math.round(s.usage.cacheRead / 1000) })}`
              : ""}
            {s.usage.cost !== undefined && ` · ${s.usage.cost.toFixed(3)} $`}
          </span>
        ) : null}
        {s.status === "busy" && (
          <button {...cn(":btn", ":sm", ":ghost")} onClick={() => void api.cancel()}>
            <CircleStop size={13} strokeWidth={1.75} />
            {t("conversation.stopTurn")}
          </button>
        )}
      </div>

      {/* There is no suggestion menu here: so the refusal carries the list, or
          you'd know you got it wrong without knowing what to type. */}
      {refused && (
        <p {...cn("refused")} onClick={() => setRefused(null)}>
          {t("conversation.unknownCommand", {
            name: refused,
            list: all(LOCAL, s.commands)
              .map((c) => c.name)
              .join(" · "),
          })}
        </p>
      )}

      <div {...cn("input")}>
        <textarea
          value={input}
          placeholder={
            s.status === "busy"
              ? t("conversation.turnRunning")
              : t("conversation.writeHere")
          }
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button
          {...cn(":btn", ":primary")}
          onClick={send}
          disabled={!input.trim() || s.status === "starting" || s.status === "dead"}
        >
          <Send size={14} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
}
