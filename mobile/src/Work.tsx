import { useEffect, useState, type FormEvent } from "react";
import {
  Check,
  CheckCheck,
  FileText,
  ListOrdered,
  MessageSquare,
  NotebookPen,
  RotateCcw,
  Send,
  X,
} from "lucide-react";
import Markdown from "./Markdown";
import { addNote, chainAct, dismiss, levelOf, useCell, type Data } from "./data";
import type { ChainTask, ChainView, Conversation, RemoteProject, TaskState } from "./supabase";

/** L'icône d'un onglet, la même que sur le PC. */
export function KindIcon({ kind, size = 14 }: { kind: string; size?: number }) {
  if (kind === "chain") return <ListOrdered size={size} strokeWidth={1.75} />;
  if (kind === "doc") return <FileText size={size} strokeWidth={1.75} />;
  if (kind === "notes") return <NotebookPen size={size} strokeWidth={1.75} />;
  return <MessageSquare size={size} strokeWidth={1.75} />;
}

/** En bas d'un écran, à la place du champ, pour qui n'a que le droit de lire. */
export function ReadOnly() {
  return <p className="readonly">Lecture seule : tu peux suivre ce projet, pas y écrire.</p>;
}

// ─── Enchaînement ────────────────────────────────────────────────────────────

/** Le mot d'un état — les mêmes que la liste des tâches du PC. */
const SAYS: Record<TaskState, string> = {
  bloquee: "à discuter",
  cadrage: "à valider",
  a_valider: "à valider",
  en_cours: "en cours",
  en_attente: "en attente",
  interrompue: "interrompue",
  echouee: "échouée",
  terminee: "terminée",
  annulee: "annulée",
};

/** Ce qu'on peut encore arrêter : rien n'est rendu, ou rien n'est parti. */
const stoppable = (s: TaskState) => s === "en_attente" || s === "en_cours" || s === "cadrage";
/** Ce qu'on peut remettre en file. */
const retriable = (s: TaskState) => s === "annulee" || s === "interrompue" || s === "echouee";

function span(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")}`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
}

function took(t: ChainTask, now: number) {
  if (!t.started) return "";
  if (t.state === "en_cours") return span(now - new Date(t.started).getTime());
  if (t.state === "en_attente" || t.state === "cadrage") return "";
  return span(new Date(t.updated).getTime() - new Date(t.started).getTime());
}

/** Les gestes refusés ou en route pour cet onglet. */
function useChainRequests(data: Data, conv: Conversation) {
  const mine = data.requests.filter(
    (r) => r.kind === "chain" && r.payload.conversation === conv.id
  );
  return {
    pending: mine.filter((r) => r.status === "pending"),
    failed: mine.filter((r) => r.status === "failed"),
  };
}

/**
 * La file d'un enchaînement : ce qui est parti, ce qui attend, ce qui est
 * rendu. Les gestes du PC, aux mêmes conditions — et aucun quand la fenêtre du
 * projet est fermée, puisque c'est elle qui fait tourner la file.
 */
export function ChainBody({
  data,
  conv,
  project,
}: {
  data: Data;
  conv: Conversation;
  project: RemoteProject;
}) {
  const view = useCell<ChainView>("conversations", conv.id, "chain", conv.updated_at + data.requests.length);
  const [open, setOpen] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const { failed } = useChainRequests(data, conv);
  // Les gestes sur la file demandent d'écrire ; valider un cadrage, de décider.
  const level = levelOf(data, project.id);
  const acts = project.live && level >= 2;
  const tasks = view?.tasks ?? [];
  const ticking = tasks.some((t) => t.state === "en_cours");

  useEffect(() => {
    if (!ticking) return;
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [ticking]);

  if (view === undefined) return null;
  const delivered = tasks.filter((t) => t.state === "a_valider").length;
  const act = (payload: Parameters<typeof chainAct>[1]) =>
    void chainAct(conv.project_id, { conversation: conv.id, ...payload });

  return (
    <div className="chain">
      {!project.live && (
        <p className="banner">
          La fenêtre de ce projet est fermée sur le PC : la file n'avance pas. Ouvre-la pour
          qu'elle reparte.
        </p>
      )}

      {project.live && view && !view.queue && tasks.some((t) => t.state === "en_attente") && (
        <div className="banner warn">
          <span>La file s'est arrêtée après un échec. La suite attend.</span>
          {acts && (
            <button className="small" onClick={() => act({ action: "resume" })}>
              Relancer la file
            </button>
          )}
        </div>
      )}

      {failed.map((r) => (
        <div key={r.id} className="failed">
          <p>{r.result?.error}</p>
          <button type="button" className="link" onClick={() => void dismiss(r.id)}>
            Retirer
          </button>
        </div>
      ))}

      {acts && delivered > 0 && (
        <button className="close-all" onClick={() => act({ action: "closeAll" })}>
          <CheckCheck size={15} strokeWidth={1.75} />
          Clore tout ({delivered})
        </button>
      )}

      {tasks.length === 0 ? (
        <p className="empty">
          Rien d'envoyé pour l'instant. Chaque demande devient une tâche, lancées l'une après
          l'autre.
        </p>
      ) : (
        <section className="card list">
          {tasks.map((t) => {
            const state = t.framing ? "en_cours" : t.state;
            const d = took(t, now);
            const shown = open === t.id;
            return (
              <div key={t.id} className={t.state === "annulee" ? "task closed" : "task"}>
                <button className="task-row" onClick={() => setOpen(shown ? null : t.id)}>
                  <span className={`task-state ${state}`} />
                  <span className="task-title">{t.title}</span>
                  <span className="meta">
                    {t.framing ? "en lecture" : SAYS[t.state]}
                    {d && ` · ${d}`}
                  </span>
                </button>
                {shown && (
                  <div className="task-detail">
                    {t.result ? (
                      <Markdown>{t.result}</Markdown>
                    ) : (
                      <p className="meta">Pas encore de compte rendu.</p>
                    )}
                    {acts && (
                      <div className="task-actions">
                        {t.state === "cadrage" && level >= 3 && (
                          <button className="small primary" onClick={() => act({ action: "approve", id: t.id })}>
                            <Check size={14} strokeWidth={2} />
                            Valider et lancer
                          </button>
                        )}
                        {(stoppable(t.state) || t.framing) && (
                          <button className="small danger" onClick={() => act({ action: "cancel", id: t.id })}>
                            <X size={14} strokeWidth={2} />
                            Annuler
                          </button>
                        )}
                        {retriable(t.state) && (
                          <button className="small" onClick={() => act({ action: "retry", id: t.id })}>
                            <RotateCcw size={14} strokeWidth={2} />
                            Remettre en file
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

/** Mettre une demande dans la file : direct, ou cadrée d'abord. */
export function ChainComposer({
  data,
  conv,
  project,
}: {
  data: Data;
  conv: Conversation;
  project: RemoteProject;
}) {
  const [text, setText] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pending } = useChainRequests(data, conv);
  const ready = project.live && !busy && text.trim() !== "";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    const err = await chainAct(conv.project_id, {
      action: "send",
      conversation: conv.id,
      text: text.trim(),
      confirm,
    });
    setError(err);
    if (!err) setText("");
    setBusy(false);
  };

  return (
    <form className="composer" onSubmit={submit}>
      {pending.length > 0 && <p className="meta">Envoi au poste…</p>}
      <div className="modes" role="radiogroup">
        <button
          type="button"
          className={!confirm ? "mode on" : "mode"}
          onClick={() => setConfirm(false)}
        >
          Direct
        </button>
        <button
          type="button"
          className={confirm ? "mode on" : "mode"}
          onClick={() => setConfirm(true)}
        >
          Avec confirmation
        </button>
      </div>
      <div className="composer-row">
        <textarea
          rows={1}
          placeholder={project.live ? "Qu'est-ce qu'il faut faire ?" : "Fenêtre du projet fermée sur le PC"}
          value={text}
          disabled={!project.live}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="send" aria-label="Mettre en file" disabled={!ready}>
          {busy ? "…" : <Send size={18} strokeWidth={1.75} />}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

// ─── Document ────────────────────────────────────────────────────────────────

export function DocBody({ conv }: { conv: Conversation }) {
  const text = useCell<string>("conversations", conv.id, "doc", conv.updated_at);
  if (text === undefined) return null;
  if (!text) return <p className="empty">Ce document n'a pas encore été publié par le poste.</p>;
  return (
    <section className="doc">
      <Markdown>{text}</Markdown>
    </section>
  );
}

// ─── Notes ───────────────────────────────────────────────────────────────────

/** Les notes du projet, relues quand le poste les republie. */
export function NotesBody({ data, project }: { data: Data; project: RemoteProject }) {
  const version = String(data.requests.filter((r) => r.kind === "note").length) + project.name;
  const [tick, setTick] = useState(0);
  const notes = useCell<string>("projects", project.id, "notes", version + tick);

  // Une note ajoutée d'ici met quelques secondes à revenir du poste.
  useEffect(() => {
    const h = setInterval(() => setTick((n) => n + 1), 5_000);
    return () => clearInterval(h);
  }, []);

  if (notes === undefined) return null;
  const failed = data.requests.filter(
    (r) => r.kind === "note" && r.status === "failed" && r.project_id === project.id
  );
  return (
    <>
      {failed.map((r) => (
        <div key={r.id} className="failed">
          <p>
            Note non ajoutée : « {r.payload.text} »
            <br />
            <span className="meta">{r.result?.error}</span>
          </p>
          <button type="button" className="link" onClick={() => void dismiss(r.id)}>
            Retirer
          </button>
        </div>
      ))}
      {notes ? (
        <section className="doc">
          <Markdown>{notes}</Markdown>
        </section>
      ) : (
        <p className="empty">Pas encore de notes dans ce projet.</p>
      )}
    </>
  );
}

/** Une idée au vol : elle s'ajoute à la fin de `notes.md`, sur le poste. */
export function NotesComposer({ data, project }: { data: Data; project: RemoteProject }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = data.requests.some((r) => r.kind === "note" && r.status === "pending" && r.project_id === project.id);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    const err = await addNote(project.id, text.trim());
    setError(err);
    if (!err) setText("");
    setBusy(false);
  };

  return (
    <form className="composer" onSubmit={submit}>
      {pending && <p className="meta">Ajout sur le poste…</p>}
      <div className="composer-row">
        <textarea
          rows={1}
          placeholder="Une idée, un bug, une envie…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="send" aria-label="Ajouter" disabled={busy || !text.trim()}>
          {busy ? "…" : <Send size={18} strokeWidth={1.75} />}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  );
}
