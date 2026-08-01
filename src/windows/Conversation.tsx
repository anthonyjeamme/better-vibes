import { useEffect, useRef, useState } from "react";
import { CircleStop, RotateCcw, Send, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { stream, useAcpStream } from "../store/acpStream";
import Stream from "../components/Stream";
import styles from "./Conversation.module.scss";

const cn = getClassName(styles);

export default function Conversation({ projectId }: { projectId: string }) {
  const s = useAcpStream();
  const [input, setInput] = useState("");
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void stream.start(projectId).catch(() => {});
  }, [projectId]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [s.entries, s.permission]);

  const send = () => {
    const text = input.trim();
    if (!text || s.status === "starting" || s.status === "dead") return;
    setInput("");
    // Pendant un tour, le message est du pilotage : il s'insère et reste
    // marqué comme tel.
    void stream.prompt(text, { steering: s.status === "busy" }).catch(() => {});
  };

  return (
    <div {...cn("Conversation")}>
      <div {...cn("stream")} ref={scroller}>
        {s.status === "starting" && <p {...cn("meta")}>Starting the agent…</p>}

        {s.resumed && s.entries.length > 0 && (
          <p {...cn("meta")}>
            <RotateCcw size={11} strokeWidth={2} /> conversation reprise
          </p>
        )}

        {s.error && (
          <div {...cn("error")}>
            <TriangleAlert size={14} strokeWidth={1.75} />
            <span>{s.error}</span>
          </div>
        )}

        <Stream entries={s.entries} projectId={projectId} />

        {s.permission && (
          <div {...cn("permission")}>
            <div {...cn("permissionTitle")}>
              Autorisation demandée
              {s.permission.params.toolCall?.title
                ? ` · ${s.permission.params.toolCall.title}`
                : ""}
            </div>
            <div {...cn("permissionActions")}>
              {(s.permission.params.options ?? []).map((o) => (
                <button
                  key={o.optionId}
                  {...cn(
                    ":btn",
                    ":sm",
                    o.kind === "allow_once" || o.kind === "allow_always"
                      ? ":primary"
                      : undefined
                  )}
                  onClick={() => stream.answerPermission(o.optionId)}
                >
                  {o.name}
                </button>
              ))}
              <button
                {...cn(":btn", ":sm", ":ghost")}
                onClick={() => stream.answerPermission(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      <div {...cn("bar")}>
        <span {...cn("statusDot", { status: s.status })} />
        <span>
          {s.status === "ready" && "ready"}
          {s.status === "busy" && "en cours…"}
          {s.status === "starting" && "starting"}
          {s.status === "dead" && "agent stopped"}
          {s.status === "idle" && "—"}
        </span>
        {s.usage.used !== undefined && s.usage.size ? (
          <span {...cn(":dim")}>
            {Math.round(s.usage.used / 1000)}k / {Math.round(s.usage.size / 1000)}k
            {s.usage.cachedRead
              ? ` · ${Math.round(s.usage.cachedRead / 1000)}k en cache`
              : ""}
            {s.usage.cost !== undefined && ` · ${s.usage.cost.toFixed(3)} $`}
          </span>
        ) : null}
        {s.status === "busy" && (
          <button {...cn(":btn", ":sm", ":ghost")} onClick={() => void stream.cancel()}>
            <CircleStop size={13} strokeWidth={1.75} />
            Stop
          </button>
        )}
      </div>

      <div {...cn("input")}>
        <textarea
          value={input}
          placeholder={
            s.status === "busy"
              ? "A turn is running — your message will join it."
              : "Write here. Enter sends, Shift+Enter adds a line."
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
