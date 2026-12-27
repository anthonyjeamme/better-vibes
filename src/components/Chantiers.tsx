import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, HardHat, MessageSquare, Plus, Send, Square, Workflow } from "lucide-react";
import getClassName from "../lib/classname";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import { running, statusOf, type Chantier, type Seen, type Status, type Sub } from "../lib/chantier";
import { streamOf, useAgentStream } from "../store/agentStream";
import { createChantier, tellChief, useChantiers, useSeen } from "../store/chantier";
import { leaveWork } from "../store/convView";
import { openConversation } from "../store/openConversation";
import { openTaskTab } from "../store/openTaskTab";
import { Markdown } from "./Markdown";
import Said from "./Said";
import styles from "./Chantiers.module.scss";

const cn = getClassName(styles);

/** La session du chef, quand elle attend une réponse : `Conversations` la dessine. */
type RenderTalk = (id: string, title: string) => ReactNode;

/**
 * **La vue Chantiers** : la liste, puis un chantier — sa fiche, ses sous-tâches,
 * et le fil de son chef. Elle montre et transmet ; ce qui avance est dans
 * `store/chantier`.
 */
export default function Chantiers({ projectId, renderTalk }: { projectId: string; renderTalk: RenderTalk }) {
  const t = useT();
  const { loaded, list, error } = useChantiers(projectId);
  const seen = useSeen(projectId, list);
  const [opened, setOpened] = useState("");
  const [creating, setCreating] = useState(false);
  const chantier = list.find((c) => c.id === opened);

  if (chantier) {
    return (
      <One
        key={chantier.id}
        projectId={projectId}
        chantier={chantier}
        seen={seen}
        renderTalk={renderTalk}
        onBack={() => setOpened("")}
      />
    );
  }
  return (
    <div {...cn("Chantiers")}>
      <div {...cn("page")}>
        <header {...cn("top")}>
          <h2>{t("chantier.title")}</h2>
          {!creating && (
            <button {...cn(":btn", ":sm")} onClick={() => setCreating(true)}>
              <Plus size={13} strokeWidth={1.75} />
              {t("chantier.new")}
            </button>
          )}
        </header>
        {creating && (
          <Create
            projectId={projectId}
            onClose={() => setCreating(false)}
            onCreated={(c) => {
              setCreating(false);
              setOpened(c.id);
            }}
          />
        )}
        {error && <p {...cn("error")}>{error}</p>}
        {loaded && !error && list.length === 0 && !creating && <p {...cn("hint")}>{t("chantier.none")}</p>}
        {list.map((c) => (
          <button key={c.id} {...cn("row")} onClick={() => setOpened(c.id)}>
            <HardHat size={14} strokeWidth={1.75} />
            <span {...cn("grow")}>
              {c.title}
              <small>{c.sheet.state || c.sheet.goal}</small>
            </span>
            <State status={overall(c, seen)} />
          </button>
        ))}
      </div>
    </div>
  );
}

/** `null` tant que les sous-tâches n'ont pas été lues : on n'annonce pas « rien ». */
const overall = (c: Chantier, seen: Record<string, Seen> | null): Status | null => {
  if (c.subs.some((s) => !seen?.[s.id])) return null;
  return statusOf(c.subs.map((s) => seen![s.id].state));
};

function State({ status }: { status: Status | null }) {
  const t = useT();
  if (!status) return <span {...cn("state")}>…</span>;
  return <span {...cn("state", status)}>{t(`chantier.status.${status}`)}</span>;
}

function Create({
  projectId,
  onClose,
  onCreated,
}: {
  projectId: string;
  onClose: () => void;
  onCreated: (c: Chantier) => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const go = async () => {
    setBusy(true);
    setError("");
    try {
      onCreated(await createChantier(projectId, title, goal));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <section {...cn("card")}>
      <label {...cn("field")}>
        {t("chantier.name")}
        <input autoFocus maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label {...cn("field")}>
        {t("chantier.goal")}
        <textarea rows={3} maxLength={600} value={goal} onChange={(e) => setGoal(e.target.value)} />
      </label>
      {error && <p {...cn("error")}>{error}</p>}
      <div {...cn("actions")}>
        <button {...cn(":btn")} disabled={busy} onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button {...cn(":btn", ":primary")} disabled={busy || !title.trim() || !goal.trim()} onClick={() => void go()}>
          {t("chantier.create")}
        </button>
      </div>
    </section>
  );
}

// -------------------------------------------------------------- un chantier

function One({
  projectId,
  chantier: c,
  seen,
  renderTalk,
  onBack,
}: {
  projectId: string;
  chantier: Chantier;
  seen: Record<string, Seen> | null;
  renderTalk: RenderTalk;
  onBack: () => void;
}) {
  const t = useT();
  return (
    <div {...cn("One")}>
      <header {...cn("top")}>
        <button {...cn(":icon")} title={t("chantier.back")} onClick={onBack}>
          <ArrowLeft size={14} strokeWidth={1.75} />
        </button>
        <h2>{c.title}</h2>
        <State status={overall(c, seen)} />
      </header>
      <div {...cn("split")}>
        <div {...cn("sheet")}>
          <section>
            <h3>{t("chantier.goal")}</h3>
            <Markdown projectId={projectId}>{c.sheet.goal}</Markdown>
          </section>
          <section>
            <h3>{t("chantier.state")}</h3>
            {c.sheet.state ? (
              <Markdown projectId={projectId}>{c.sheet.state}</Markdown>
            ) : (
              <p {...cn("hint")}>{t("chantier.noState")}</p>
            )}
          </section>
          {c.sheet.decisions.length > 0 && (
            <section>
              <h3>{t("chantier.decisions")}</h3>
              <ul>
                {c.sheet.decisions.map((d, i) => (
                  <li key={i}>
                    <Markdown projectId={projectId}>{d}</Markdown>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <h3>{t("chantier.subs")}</h3>
            {c.subs.length === 0 && <p {...cn("hint")}>{t("chantier.noSubs")}</p>}
            {[...c.subs].reverse().map((s) => (
              <SubRow key={s.id} sub={s} seen={seen?.[s.id]} />
            ))}
          </section>
        </div>
        <Chief projectId={projectId} chantier={c} renderTalk={renderTalk} />
      </div>
    </div>
  );
}

function SubRow({ sub, seen }: { sub: Sub; seen?: Seen }) {
  const t = useT();
  const Icon = sub.kind === "process" ? Workflow : MessageSquare;
  // Une conversation close n'a plus d'onglet où aller.
  const closed = sub.kind === "conversation" && seen?.state === "done";
  const open = () => {
    leaveWork();
    if (sub.kind === "process") openTaskTab(sub.id, sub.title, "process");
    else openConversation(sub.id);
  };
  return (
    <button {...cn("row")} disabled={closed} title={closed ? t("chantier.closed") : undefined} onClick={open}>
      <Icon size={13} strokeWidth={1.75} />
      <span {...cn("grow")}>
        {sub.title}
        {seen?.line && <small>{seen.line.slice(0, 200)}</small>}
      </span>
      <State status={seen?.state ?? null} />
    </button>
  );
}

/** Le fil du chef : les échanges gardés, et le tour en cours. */
function Chief({
  projectId,
  chantier: c,
  renderTalk,
}: {
  projectId: string;
  chantier: Chantier;
  renderTalk: RenderTalk;
}) {
  const t = useT();
  const turn = running(c);
  const s = useAgentStream(turn?.id ?? "");
  const asks = !!turn && !!(s.permission || s.elicitation || s.ask);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const foot = useRef<HTMLDivElement>(null);
  const last = c.turns[c.turns.length - 1];
  // `void` : ce défilement rend une promesse, que React prendrait pour un nettoyage.
  useEffect(() => void foot.current?.scrollIntoView({ block: "end" }), [c.turns.length, last?.reply, asks]);

  // Ce qu'il fait, en une ligne : la réponse, elle, s'affiche une fois finie.
  const step = [...s.entries].reverse().find((e) => e.kind === "tool");
  const doing = step?.kind === "tool" ? step.said || step.brief || step.title : "";

  const send = async () => {
    const said = text.trim();
    if (!said || turn || sending) return;
    setSending(true);
    setError("");
    try {
      await tellChief(projectId, c.id, said);
      setText("");
    } catch (e) {
      setError(errorText(e));
    }
    setSending(false);
  };

  return (
    <div {...cn("chief")}>
      <div {...cn("thread")}>
        {c.turns.length === 0 && <p {...cn("hint")}>{t("chantier.hello")}</p>}
        {c.turns.map((k) => (
          <div key={k.id} {...cn("turn")}>
            <div {...cn("said")}>
              <Said text={k.text} />
            </div>
            {k.reply !== undefined && (
              <div {...cn("reply", { failed: !!k.failed })}>
                <Markdown projectId={projectId}>{k.reply}</Markdown>
              </div>
            )}
          </div>
        ))}
        {turn && !asks && <p {...cn("doing")}>{doing ? doing.slice(0, 160) : t("chantier.thinking")}</p>}
        {turn && asks && <div {...cn("live")}>{renderTalk(turn.id, t("chantier.chief"))}</div>}
        <div ref={foot} />
      </div>
      {error && <p {...cn("error")}>{error}</p>}
      <div {...cn("input")}>
        <textarea
          rows={2}
          value={text}
          placeholder={t("chantier.write")}
          aria-label={t("chantier.write")}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void send();
          }}
        />
        {turn ? (
          <button {...cn(":icon")} title={t("conversation.stopTurn")} onClick={() => void streamOf(turn.id).cancel()}>
            <Square size={11} strokeWidth={2.5} />
          </button>
        ) : (
          <button {...cn(":icon")} title={t("conversation.send")} disabled={!text.trim() || sending} onClick={() => void send()}>
            <Send size={13} strokeWidth={1.75} />
          </button>
        )}
      </div>
    </div>
  );
}
