import { useEffect, useRef, useState } from "react";
import { CircleStop, RotateCcw, Send, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { all, CLEAR, route } from "../lib/commands";
import { stream, useAcpStream } from "../store/acpStream";
import Stream from "../components/Stream";
import styles from "./Conversation.module.scss";

const cn = getClassName(styles);

/**
 * Ce que **cette** surface sait faire elle-même.
 *
 * Pas de `/rename` : ce fil n'a pas d'onglet, donc pas de titre à changer. La
 * liste diffère de celle des colonnes, et c'est voulu — ce qui ne doit pas
 * différer, c'est la façon d'aiguiller, et elle vit dans `lib/commands`.
 */
const LOCAL = [CLEAR];

export default function Conversation({ projectId }: { projectId: string }) {
  const s = useAcpStream();
  const [input, setInput] = useState("");
  /** La commande qu'on a refusé d'envoyer, s'il y en a une. */
  const [refused, setRefused] = useState<string | null>(null);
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

    // Cette surface n'aiguillait rien : `/clear` partait à l'agent comme du
    // texte, alors qu'il repart de zéro dans une colonne. Même champ apparent,
    // deux comportements — c'est le piège que la règle partagée referme.
    const where = route(text, LOCAL, s.commands);
    if (where.to === "local") {
      setInput("");
      setRefused(null);
      void stream.clear();
      return;
    }
    // On garde le brouillon : on corrige un mot, on ne retape pas la phrase.
    if (where.to === "nowhere") {
      setRefused(where.name);
      return;
    }

    setInput("");
    setRefused(null);
    // Pendant un tour, le message est du pilotage : il s'insère et reste
    // marqué comme tel.
    void stream
      .prompt(text, { steering: s.status === "busy", command: where.command })
      .catch(() => {});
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

      {/* Il n'y a pas de menu de suggestions ici : le refus porte donc la
          liste, sinon on saurait s'être trompé sans savoir quoi taper. */}
      {refused && (
        <p {...cn("refused")} onClick={() => setRefused(null)}>
          <b>{refused}</b> n'existe pas ici. Connues :{" "}
          {all(LOCAL, s.commands)
            .map((c) => c.name)
            .join(" · ")}
        </p>
      )}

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
