import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Crosshair,
  MessageSquare,
  PanelsTopLeft,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { ipc } from "../ipc";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { subscribe } from "../lib/subscribe";
import { stream, useAcpStream } from "../store/acpStream";
import CommitConfirm from "../components/CommitConfirm";
import Deploys from "../components/Deploys";
import Git from "../components/Git";
import { parseTaskResult, taskPrompt, tasks as api, type Task } from "../tasks";
import { framePrompt, parseFraming } from "../lib/framing";
import type { Project } from "../types";
import Conversation from "./Conversation";
import Conversations from "./Conversations";
import Captures from "../components/Captures";
import Modal from "../components/Modal";
import NotesDock from "../components/NotesDock";
import Quota from "../components/Quota";
import Services from "../components/Services";
import Threads from "../components/Threads";
import Subjects from "../components/Subjects";
import { useAutoCompact } from "../store/compact";
import SplitPane from "../components/SplitPane";
import TaskCard from "../components/TaskCard";
import BottomBar from "../components/BottomBar";
import TaskDetail from "../components/TaskDetail";
import { useOpenTask } from "../store/openTask";
import { bottom } from "../store/bottom";
import TaskList from "../components/TaskList";
import styles from "./Workspace.module.scss";

const cn = getClassName(styles);

/** Display order: what is waiting for the human first. */
const ORDER: Record<Task["state"], number> = {
  // “To discuss” comes first: it's the only state where someone is waiting for
  // an answer from you to be able to carry on.
  bloquee: 0,
  // Puis le cadrage : il attend un regard, et il l'attend **avant** qu'une
  // ligne soit écrite. Le laisser derrière ce qui est déjà fait, ce serait
  // relire des diffs pendant qu'une intention attend d'être validée.
  cadrage: 1,
  a_valider: 2,
  en_cours: 3,
  en_attente: 4,
  echouee: 4,
  terminee: 5,
};

export default function Workspace({
  projectId,
  mode,
  onLoaded,
  onWaiting,
}: {
  projectId: string;
  /** Workshop or columns. The right-hand panel stays the same in both. */
  mode: "board" | "conversations";
  onLoaded: (name: string) => void;
  /** Reports what is awaiting arbitration, for the window title. */
  onWaiting: (n: number) => void;
}) {
  const t = useT();
  const [project, setProject] = useState<Project | null>(null);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<"board" | "conversation">("board");

  const [list, setList] = useState<Task[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  /** La tâche dont on attend le cadrage. Distincte de `running` : rien ne
   *  s'écrit pendant ce tour-là, et les deux fins de tour ne font pas la même
   *  chose. */
  const [framing, setFraming] = useState<string | null>(null);
  const [committing, setCommitting] = useState<Task | null>(null);
  const [gitKey, setGitKey] = useState(0);
  const s = useAcpStream();
  // Au-dessus des branches d'affichage : un fil se refroidit qu'on regarde
  // l'atelier, une conversation ou rien du tout.
  useAutoCompact(projectId);
  const consumed = useRef(0);
  const [prompting, setPrompting] = useState(false);
  const [draft, setDraft] = useState("");

  const [capturing, setCapturing] = useState(false);
  const [note, setNote] = useState("");
  const [saved, setSaved] = useState(false);

  /**
   * The register for reports, set by **the project**.
   *
   * Not a personal preference: the result is written once into a file everyone
   * re-reads. The shape, on the other hand, isn't negotiable — it is the
   * contract between the agent, the file and the screen.
   */
  const [style, setStyle] = useState("");
  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) => setStyle(s.reportStyle ?? ""))
      .catch(() => {});
  }, [projectId]);

  /**
   * The lens: see everything, or see only one area (charter §3).
   *
   * The chips are **derived from the tasks**, not from `domains.json`: an area
   * declared but empty has nothing to offer, and the list can't lie about what
   * it holds. Same principle as everywhere else here — collections come from
   * their members.
   *
   * **Here, and not further down.** This component has an early `return` while
   * the project isn't read: a hook declared after it would be skipped on that
   * render, and the order of hooks would change. No compiler says so.
   */
  const [lens, setLens] = useState<string | null>(null);
  const zones = useMemo(() => {
    const seen = new Map<string, number>();
    for (const t of list) {
      if (t.parent) continue;
      for (const d of t.domain ?? []) seen.set(d, (seen.get(d) ?? 0) + 1);
    }
    return [...seen.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    ) as [string, number][];
  }, [list]);

  /* Une commande longue qui démarre **n'ouvre plus la barre du bas**.
   *
   * Elle le faisait, et c'était juste tant que le lancement n'avait aucune
   * autre trace : sans elle on n'apprenait rien. Le fil porte maintenant sa
   * ligne et le bandeau au-dessus du champ la liste, donc l'ouverture d'office
   * ne prévient plus de rien — elle prend un tiers de l'écran pour une
   * information déjà à sa place, et au milieu de ce qu'on était en train de
   * lire.
   *
   * Le geste reste à un clic, et il appartient à celui qui veut lire. */

  // An area that empties must not leave an empty screen with no explanation.
  useEffect(() => {
    if (lens && !zones.some(([id]) => id === lens)) setLens(null);
  }, [zones, lens]);

  const reload = useCallback(async () => {
    const next = await api.list(projectId);
    setList(next);
    onWaiting(next.filter((t) => t.state === "a_valider").length);
  }, [projectId, onWaiting]);

  useEffect(() => {
    void ipc.getProject(projectId).then((p) => {
      setProject(p);
      setReady(true);
      if (p) onLoaded(p.name);
    });
    void reload();
  }, [projectId, onLoaded, reload]);

  // Tasks live in files, and the preview creates them too. Without this
  // listener, the board ignored everything not born in it.
  useEffect(
    () => subscribe(listen("tasks://changed", () => void reload())),
    [reload]
  );

  /* Ctrl+ù : show or hide the bottom bar.
   *
   * `ù` is on the `Quote` key of an AZERTY keyboard, and on nothing at all
   * elsewhere — so we test both what was typed and where it was typed, the
   * same way the new-window shortcut does. In the capture phase, or a focused
   * field would swallow it. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.key !== "ù" && e.code !== "Quote") return;
      e.preventDefault();
      bottom.toggle();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  // Ctrl+K: create a task. In the capture phase, to run before any field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.code !== "KeyK" && e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      e.stopPropagation();
      setPrompting(true);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  /**
   * End of turn: we only file the result when **no turn is in flight any**
   * **more**. Otherwise a steering message would close the task prematurely.
   */
  /**
   * Fin du tour de cadrage : on range les quatre champs et on s'arrête là.
   *
   * Rien ne s'exécute derrière — c'est tout l'objet. Si l'agent n'a rien rendu
   * d'exploitable, la tâche retombe en attente plutôt que de partir en travaux
   * sur un cadrage qu'on n'a pas pu lire.
   */
  useEffect(() => {
    if (!framing || s.turnSeq === 0 || s.inFlight > 0) return;
    if (consumed.current === s.turnSeq) return;
    consumed.current = s.turnSeq;

    const id = framing;
    setFraming(null);

    void (async () => {
      const f = parseFraming(s.lastTurnText);
      if (f) await api.setFraming(projectId, id, f);
      await reload();
    })();
  }, [framing, s.turnSeq, s.inFlight, s.lastTurnText, projectId, reload]);

  useEffect(() => {
    if (!running || s.turnSeq === 0 || s.inFlight > 0) return;
    if (consumed.current === s.turnSeq) return;
    consumed.current = s.turnSeq;

    const id = running;
    setRunning(null);

    void (async () => {
      const parsed = parseTaskResult(s.lastTurnText);
      if (parsed) {
        await api.setResult(projectId, id, parsed.resume, parsed.checks, parsed.notes);
      } else {
        // We never lose the result: failing a structure, we keep the text, and
        // we say so.
        await api.setResult(
          projectId,
          id,
          s.lastTurnText.trim().slice(-1500) ||
            "L'agent n'a rien rendu d'exploitable.",
          []
        );
      }
      await reload();
    })();
  }, [running, s.turnSeq, s.inFlight, s.lastTurnText, projectId, reload]);

  /* A chip clicked in a conversation opens the record here.
   *
   * The workshop is the only screen that can: running a task, ticking a check
   * and closing it are its handlers. The conversation only says which task —
   * see `store/openTask`.
   *
   * **Above the early return, like every hook here.** Placed below it, these
   * two didn't exist while the project was being read and appeared once it
   * was: React counts more hooks than in the previous render and refuses to
   * go on — the whole screen replaced by a stack trace. Nothing in the types
   * says it. */
  useOpenTask(useCallback((id: string) => setOpenId(id), []));

  /**
   * « Lance cette tâche », demandé depuis une conversation.
   *
   * **Le lancement reste ici**, et c'est volontaire : il ouvre la session,
   * envoie le brief et surveille la fin du tour. Rust ne sait rien faire de
   * tout ça, et le dupliquer là-bas ferait deux chemins de lancement à tenir
   * d'accord. L'outil MCP ne fait donc que **demander** — c'est l'atelier qui
   * exécute, exactement comme quand on clique.
   *
   * **Et notre bascule en `en_cours` sert d'accusé de réception.** `task_start`
   * l'attend sur le disque avant de répondre : s'il ne la voit pas, il dit à
   * l'agent que la tâche n'est **pas** partie, au lieu d'annoncer un lancement
   * qui n'a eu lieu nulle part. Rien à ajouter pour ça — le premier geste de
   * `run` est déjà ce signal.
   *
   * Le projet est filtré : quatre fenêtres ouvertes, et un lancement demandé
   * dans l'une partirait dans les quatre.
   *
   * Au-dessus du retour anticipé, comme tous les hooks ici — et `run` n'existe
   * que plus bas, d'où la boîte qu'on renseigne après lui.
   */
  const launch = useRef<{ run?: (t: Task) => Promise<void>; list: Task[] }>({
    list: [],
  });
  useEffect(
    () =>
      subscribe(
        listen<{ projectId: string; id: string }>("tasks://start", (e) => {
          if (e.payload.projectId !== projectId) return;
          const task = launch.current.list.find((t) => t.id === e.payload.id);
          if (task) void launch.current.run?.(task);
        })
      ),
    [projectId]
  );

  if (!ready) return <div {...cn("booting")} />;

  // A pending permission would block the task silently: a discreet signal,
  // arbitration in the conversation. The two-step rule.
  const needsAnswer = s.permission !== null && view !== "conversation";

  /**
   * Premier temps : il lit, il ne touche à rien, il rend ce qu'il a compris.
   *
   * C'est l'invariant 1, et il n'existait nulle part : on validait le diff
   * faute de pouvoir valider l'intention. Cinq lignes lues avant coûtent cent
   * fois moins que quatre cents lignes de diff après.
   */
  const frame = async (task: Task) => {
    if (running) return;
    setFraming(task.id);
    try {
      await stream.start(projectId);
      await stream.prompt(framePrompt(task.request), { echoText: task.request });
    } catch (e) {
      setFraming(null);
      console.error(e);
    }
  };

  const run = async (task: Task) => {
    if (running) return;
    setRunning(task.id);
    await api.setState(projectId, task.id, "en_cours");
    await reload();
    // We do NOT switch to the conversation: running a task must not eject you
    // from the board. The card says “running”, which is enough — and watching
    // an agent work is precisely what we want to stop doing.
    try {
      // Idempotent start: if the session exists, we get it back.
      await stream.start(projectId);
      // We send the technical prompt, but we show the human request.
      await stream.prompt(taskPrompt(task.request, style), {
        echoText: task.request,
      });
    } catch (e) {
      setRunning(null);
      await api.setState(projectId, task.id, "echouee");
      await reload();
      console.error(e);
    }
  };

  // Ce que l'écouteur ci-dessus appellera. Renseigné ici parce que `run` et
  // `list` n'existent qu'à partir d'ici ; tant qu'il ne l'est pas, un
  // lancement demandé ne trouve personne, ce qui est exactement vrai.
  launch.current = { run, list };

  const create = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setPrompting(false);
    const task = await api.create(projectId, text);
    await reload();
    void frame(task);
  };

  const capture = async () => {
    const text = note.trim();
    if (!text) return;
    await invoke("capture_create", {
      projectId,
      capture: { text, url: "", service: "" },
      stamp: new Date().toLocaleString("fr-FR", {
        dateStyle: "short",
        timeStyle: "short",
      }),
    });
    setNote("");
    setSaved(true);
    window.setTimeout(() => setSaved(false), 1800);
  };

  // Subtasks aren't cards: they are their parent's progress. Leaving them at
  // the same level would turn a batch of six touch-ups into seven lines to
  // follow — exactly the plan dump we forbid ourselves.
  const sorted = [...list]
    .filter((t) => !t.parent)
    .filter((t) => !lens || (t.domain ?? []).includes(lens))
    .sort(
      (a, b) =>
        ORDER[a.state] - ORDER[b.state] || b.updated.localeCompare(a.updated)
    );

  const progress = (id: string) => {
    const kids = list.filter((t) => t.parent === id);
    if (kids.length === 0) return null;
    const done = kids.filter(
      (t) => t.state === "terminee" || t.state === "a_valider"
    ).length;
    return `${done} sur ${kids.length}`;
  };

  /**
   * Corriger la nature. **L'écran d'abord** : corriger une étiquette ne peut
   * pas être refusé, et attendre le disque ferait clignoter le menu.
   */
  const setNature = (task: Task, nature: string) => {
    setList((l) => l.map((x) => (x.id === task.id ? { ...x, nature } : x)));
    void api.setNature(projectId, task.id, nature).catch(() => {});
  };

  /** Retirer une tâche, et ses sous-tâches avec elle — comme le fait Rust. */
  const removeTask = (task: Task) => {
    const gone = new Set([
      task.id,
      ...list.filter((k) => k.parent === task.id).map((k) => k.id),
    ]);
    setList((l) => l.filter((x) => !gone.has(x.id)));
    void api.remove(projectId, task.id).catch(() => void reload());
  };

  const open = list.find((t) => t.id === openId) ?? null;

  return (
    <div {...cn("Workspace")}>
      {mode === "conversations" ? (
        // The right-hand panel doesn't move: git, services and notes hold for
        // the project, not for a mode. Its width, though, is yours.
        <SplitPane id="workspace-side" min={260} max={640} initial={340}>
          <Conversations projectId={projectId} />
          <div {...cn("sidePane")}>
            <Services projectId={projectId} />
            <Git projectId={projectId} refreshKey={gitKey} />
            <Deploys projectId={projectId} refreshKey={gitKey} />
            {/* Between the environment and the plan: in conversation mode,
                knowing what is open saves going back to the workshop to ask. It
                isn't in the workshop, where tasks are already the centre. */}
            {/* Les mêmes gestes que sur une carte : en mode conversation, ce
                panneau est la seule vue des tâches, et y renvoyer à l'atelier
                pour lancer ce qu'on vient de décider en écrivant serait le
                détour que ce panneau existe pour éviter. */}
            <TaskList
              tasks={list}
              busy={running !== null}
              onOpen={setOpenId}
              onRun={(t) => void run(t)}
              onNature={setNature}
              onDelete={removeTask}
            />
            {/* Au-dessus du forfait, et c'est la même question à deux échelles :
                l'un dit ce qui reste pour la semaine, l'autre ce que va coûter
                le prochain message selon le fil où on l'écrit. Sa place est ici
                plus qu'à l'atelier — c'est en écrivant qu'on choisit un fil. */}
            <Threads projectId={projectId} />
            {/* Sous les fils, et pas au-dessus : les fils sont ce qui existe,
                les sujets ce qu'on aimerait qu'ils suivent. On regarde d'abord
                ce qui est ouvert. */}
            <Subjects projectId={projectId} />
            <Quota />
          </div>
        </SplitPane>
      ) : view === "conversation" && project ? (
        <Conversation projectId={projectId} />
      ) : (
        <main {...cn("body")}>
          {/* Left: what comes in. Centre: what is being done.
              Right: the environment. The board reads as a flow. */}
          <aside {...cn("inbox")}>
            <Captures projectId={projectId} onCreated={() => void reload()} />
          </aside>

          <div {...cn("tasks")}>
            {needsAnswer && (
              <button
                {...cn("pending")}
                onClick={() => setView("conversation")}
              >
                <TriangleAlert size={13} strokeWidth={1.75} />
                {t("workspace.permissionWaiting")}
              </button>
            )}

            {zones.length > 0 && (
              <div {...cn("lens")}>
                <button
                  {...cn("chip", { on: lens === null })}
                  onClick={() => setLens(null)}
                >
                  All
                </button>
                {zones.map(([id, n]) => (
                  <button
                    key={id}
                    {...cn("chip", { on: lens === id })}
                    onClick={() => setLens(lens === id ? null : id)}
                  >
                    {id}
                    <span {...cn("chipCount")}>{n}</span>
                  </button>
                ))}
              </div>
            )}

            {sorted.length === 0 ? (
              <div {...cn("empty")}>
                <p>{lens ? t("workspace.nothingIn", { lens }) : t("workspace.noTasks")}</p>
                <button {...cn(":btn")} onClick={() => setPrompting(true)}>
                  <Plus size={14} strokeWidth={1.75} />
                  {t("workspace.newTask")}
                  <kbd>Ctrl+K</kbd>
                </button>
              </div>
            ) : (
              <div {...cn("grid")}>
                {sorted.map((t) => (
                  <TaskCard
                    key={t.id}
                    task={t}
                    subtasks={list.filter((k) => k.parent === t.id)}
                    busy={running !== null}
                    progress={progress(t.id)}
                    onOpen={() => setOpenId(t.id)}
                    onRun={() => void run(t)}
                    onNature={(n) => setNature(t, n)}
                    onDelete={
                      // Not from under an agent writing into it.
                      t.state === "en_cours" ? undefined : () => removeTask(t)
                    }
                  />
                ))}
              </div>
            )}
          </div>

          <aside {...cn("side")}>
            <Services projectId={projectId} />
            <Git projectId={projectId} refreshKey={gitKey} />
            {/* Under git, deliberately: push above, what the push became just
                below — the eye follows the delivery downwards. */}
            <Deploys projectId={projectId} refreshKey={gitKey} />
            {/* Au-dessus du forfait, et c'est la même question posée à deux
                échelles : celui-ci dit ce qui reste pour la semaine, celui-là
                ce que le prochain message va coûter là où on va l'écrire. */}
            <Threads projectId={projectId} />
            <Quota />
            {/* The workshop has no tabs: notes are called up from the bottom of
                the column. In conversations mode they have their own. */}
            <NotesDock projectId={projectId} />
          </aside>
        </main>
      )}

      {prompting && (
        <Modal
          title={t("workspace.newTask")}
          subtitle={t("workspace.newTaskHint")}
          onClose={() => setPrompting(false)}
        >
          <textarea
            {...cn("draft")}
            autoFocus
            value={draft}
            placeholder={t("workspace.taskPlaceholder")}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void create();
              }
            }}
          />
          <div {...cn("draftActions")}>
            <button
              {...cn(":btn", ":primary")}
              disabled={!draft.trim() || running !== null}
              onClick={() => void create()}
            >
              {t("workspace.createAndRun")}
            </button>
            {running !== null && (
              <span {...cn("hint")}>{t("workspace.taskRunning")}</span>
            )}
          </div>
        </Modal>
      )}

      {open && (
        <TaskDetail
          task={open}
          // Les enfants viennent d'ici : le détail ne connaît qu'une tâche, et
          // la filiation se lit dans la liste complète — c'est déjà comme ça
          // que le tableau calcule sa progression.
          kids={list.filter((k) => k.parent === open.id)}
          // Le lien latéral, résolu des deux côtés au même endroit que la
          // filiation. `find` peut ne rien rendre : l'origine a pu être
          // supprimée depuis, et un renvoi vers rien ne s'affiche pas.
          origin={list.find((t) => t.id === open.born) ?? null}
          births={list.filter((t) => t.born === open.id)}
          onOpen={setOpenId}
          // Valider le cadrage, c'est lancer : l'exécution part avec le brief
          // qu'on vient de lire, pas avec la demande d'origine.
          onApprove={() => void run(open)}
          // Corriger plutôt que rejeter. On repart en cadrage avec la phrase en
          // plus — l'agent n'a pas à tout reprendre pour un mot de travers.
          onReframe={(fix) => {
            setFraming(open.id);
            void stream.prompt(framePrompt(`${open.request}

Correction : ${fix}`), {
              echoText: fix,
            });
          }}
          projectId={projectId}
          busy={running !== null}
          onClose={() => setOpenId(null)}
          onRun={() => {
            setOpenId(null);
            void run(open);
          }}
          onToggle={async (i, done) => {
            await api.toggleCheck(projectId, open.id, i, done);
            await reload();
          }}
          // Approval opens the commit surface: integration is a human act, and
          // it leaves a consultable trace.
          onDone={() => {
            setOpenId(null);
            setCommitting(open);
          }}
        />
      )}

      {committing && (
        <CommitConfirm
          task={committing}
          projectId={projectId}
          onClose={() => setCommitting(null)}
          onCommitted={async (hash) => {
            await api.setCommit(projectId, committing.id, hash);
            setCommitting(null);
            setGitKey((k) => k + 1);
            await reload();
          }}
          onSkip={async () => {
            await api.setState(projectId, committing.id, "terminee");
            setCommitting(null);
            await reload();
          }}
        />
      )}

      {capturing && (
        <div {...cn("capture")}>
          <textarea
            autoFocus
            value={note}
            placeholder={t("workspace.capturePlaceholder")}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void capture();
              }
              if (e.key === "Escape") setCapturing(false);
            }}
          />
          {saved && <span {...cn("saved")}>captured</span>}
          <button
            {...cn(":btn", ":primary")}
            disabled={!note.trim()}
            onClick={() => void capture()}
          >
            {t("workspace.capture")}
          </button>
        </div>
      )}

      {/* Under everything, across the whole width — which is the only reason
          it exists. It takes an implicit row of the grid, so it pushes the
          content up rather than covering it. */}
      <BottomBar projectId={projectId} />

      {/* None of this means anything in columns: the task and the capture
          belong to the workshop, and “Conversation” already switches there. */}
      <footer {...cn("foot", { hidden: mode === "conversations" })}>
        <button {...cn(":btn", ":sm")} onClick={() => setPrompting(true)}>
          <Plus size={13} strokeWidth={1.75} />
          {t("workspace.task")}
        </button>
        <button
          {...cn(":btn", ":sm", capturing ? undefined : ":ghost")}
          onClick={() => setCapturing((v) => !v)}
        >
          <Crosshair size={13} strokeWidth={1.75} />
          {t("workspace.capture")}
        </button>
        <button
          {...cn(":btn", ":sm", ":ghost")}
          onClick={() =>
            setView((v) => (v === "conversation" ? "board" : "conversation"))
          }
        >
          {view === "conversation" ? (
            <>
              <PanelsTopLeft size={13} strokeWidth={1.75} />
              {t("workspace.board")}
            </>
          ) : (
            <>
              <MessageSquare size={13} strokeWidth={1.75} />
              {t("prefs.conversation")}
            </>
          )}
        </button>
      </footer>
    </div>
  );
}
