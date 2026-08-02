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
import { subscribe } from "../lib/subscribe";
import { stream, useAcpStream } from "../store/acpStream";
import CommitConfirm from "../components/CommitConfirm";
import Git from "../components/Git";
import { parseTaskResult, taskPrompt, tasks as api, type Task } from "../tasks";
import type { Project } from "../types";
import Conversation from "./Conversation";
import Conversations from "./Conversations";
import Captures from "../components/Captures";
import Modal from "../components/Modal";
import NotesDock from "../components/NotesDock";
import Quota from "../components/Quota";
import Services from "../components/Services";
import SplitPane from "../components/SplitPane";
import TaskCard from "../components/TaskCard";
import TaskDetail from "../components/TaskDetail";
import TaskList from "../components/TaskList";
import styles from "./Workspace.module.scss";

const cn = getClassName(styles);

/** Ordre d'affichage : ce qui attend l'humain d'abord. */
const ORDER: Record<Task["state"], number> = {
  // « À discuter » vient en premier : c'est le seul état où quelqu'un attend
  // une réponse de toi pour pouvoir continuer.
  bloquee: 0,
  a_valider: 1,
  en_cours: 2,
  en_attente: 3,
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
  /** Atelier ou colonnes. Le panneau de droite reste le même dans les deux. */
  mode: "board" | "conversations";
  onLoaded: (name: string) => void;
  /** Remonte ce qui attend un arbitrage, pour le titre de fenêtre. */
  onWaiting: (n: number) => void;
}) {
  const [project, setProject] = useState<Project | null>(null);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<"board" | "conversation">("board");

  const [list, setList] = useState<Task[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [committing, setCommitting] = useState<Task | null>(null);
  const [gitKey, setGitKey] = useState(0);
  const s = useAcpStream();
  const consumed = useRef(0);
  const [prompting, setPrompting] = useState(false);
  const [draft, setDraft] = useState("");

  const [capturing, setCapturing] = useState(false);
  const [note, setNote] = useState("");
  const [saved, setSaved] = useState(false);

  /**
   * Le registre des comptes rendus, réglé par **le projet**.
   *
   * Pas une préférence personnelle : le rendu est écrit une fois dans un
   * fichier que tout le monde relit. La forme, elle, n'est pas négociable —
   * elle est le contrat entre l'agent, le fichier et l'écran.
   */
  const [style, setStyle] = useState("");
  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) => setStyle(s.reportStyle ?? ""))
      .catch(() => {});
  }, [projectId]);

  /**
   * La lentille : voir tout, ou ne voir qu'une zone (charte §3).
   *
   * Les puces sont **dérivées des tâches**, pas de `domains.json` : une zone
   * déclarée mais vide n'a rien à proposer, et la liste ne peut pas mentir sur
   * ce qu'elle contient. Même principe que partout ailleurs ici — les
   * collections viennent de leurs membres.
   *
   * **Ici, et pas plus bas.** Ce composant a un `return` anticipé tant que le
   * projet n'est pas lu : un hook déclaré après lui serait sauté à ce
   * rendu-là, et l'ordre des hooks changerait. Aucun compilateur ne le dit.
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

  // Une zone qui se vide ne doit pas laisser un écran vide sans explication.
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

  // Les tâches vivent dans des fichiers, et l'aperçu en crée aussi. Sans cette
  // écoute, le tableau ignorait tout ce qui n'était pas né chez lui.
  useEffect(
    () => subscribe(listen("tasks://changed", () => void reload())),
    [reload]
  );

  // Ctrl+K : créer une tâche. En capture, pour passer avant tout champ.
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
   * Fin de tour : on ne range le rendu que lorsque **plus aucun tour n'est en
   * vol**. Sinon un message d'intervention clôturerait la tâche prématurément.
   */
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
        // On ne perd jamais le rendu : à défaut de structure, on garde le
        // texte, et on le dit.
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

  if (!ready) return <div {...cn("booting")} />;

  // Une autorisation attendue bloquerait la tâche en silence : signal discret,
  // arbitrage dans la conversation. La règle des deux temps.
  const needsAnswer = s.permission !== null && view !== "conversation";

  const run = async (task: Task) => {
    if (running) return;
    setRunning(task.id);
    await api.setState(projectId, task.id, "en_cours");
    await reload();
    // On ne bascule PAS sur la conversation : lancer une tâche ne doit pas
    // éjecter du tableau. La carte dit « en cours », ça suffit — et regarder
    // travailler un agent est précisément ce qu'on veut arrêter de faire.
    try {
      // Démarrage idempotent : si la session existe, on la récupère.
      await stream.start(projectId);
      // On envoie le prompt technique, mais on affiche la demande humaine.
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

  const create = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setPrompting(false);
    const task = await api.create(projectId, text);
    await reload();
    void run(task);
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

  // Les sous-tâches ne sont pas des cartes : ce sont la progression de leur
  // parent. Les laisser au même rang transformerait un lot de six retouches en
  // sept lignes à suivre — exactement le déversement de plan qu'on s'interdit.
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

  const open = list.find((t) => t.id === openId) ?? null;

  return (
    <div {...cn("Workspace")}>
      {mode === "conversations" ? (
        // Le panneau de droite ne bouge pas : git, services et notes valent
        // pour le projet, pas pour un mode. Sa largeur, elle, t'appartient.
        <SplitPane id="workspace-side" min={260} max={640} initial={340}>
          <Conversations projectId={projectId} />
          <div {...cn("sidePane")}>
            <Services projectId={projectId} />
            <Git projectId={projectId} refreshKey={gitKey} />
            {/* Entre l'environnement et le forfait : en conversation, savoir ce
                qui est ouvert évite d'aller le redemander à l'atelier. Elle
                n'est pas dans l'atelier, où les tâches sont déjà le centre. */}
            <TaskList tasks={list} onOpen={setOpenId} />
            <Quota />
          </div>
        </SplitPane>
      ) : view === "conversation" && project ? (
        <Conversation projectId={projectId} />
      ) : (
        <main {...cn("body")}>
          {/* Gauche : ce qui arrive. Centre : ce qui se fait.
              Droite : l'environnement. Le tableau se lit comme un flux. */}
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
                A permission is waiting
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
                <p>{lens ? `Nothing in ${lens}.` : "No tasks."}</p>
                <button {...cn(":btn")} onClick={() => setPrompting(true)}>
                  <Plus size={14} strokeWidth={1.75} />
                  New task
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
                    onNature={(n) => {
                      // L'écran d'abord : corriger une étiquette ne peut pas
                      // être refusé.
                      setList((l) =>
                        l.map((x) => (x.id === t.id ? { ...x, nature: n } : x))
                      );
                      void api.setNature(projectId, t.id, n).catch(() => {});
                    }}
                    onDelete={
                      // Pas sous les pieds d'un agent qui écrit dedans.
                      t.state === "en_cours"
                        ? undefined
                        : () => {
                            const gone = new Set([
                              t.id,
                              ...list.filter((k) => k.parent === t.id).map((k) => k.id),
                            ]);
                            setList((l) => l.filter((x) => !gone.has(x.id)));
                            void api.remove(projectId, t.id).catch(() => void reload());
                          }
                    }
                  />
                ))}
              </div>
            )}
          </div>

          <aside {...cn("side")}>
            <Services projectId={projectId} />
            <Git projectId={projectId} refreshKey={gitKey} />
            <Quota />
            {/* L'atelier n'a pas d'onglets : les notes s'y appellent depuis le
                bas de la colonne. En mode conversations elles ont le leur. */}
            <NotesDock projectId={projectId} />
          </aside>
        </main>
      )}

      {prompting && (
        <Modal
          title="New task"
          subtitle="Describe what needs doing. Enter to run."
          onClose={() => setPrompting(false)}
        >
          <textarea
            {...cn("draft")}
            autoFocus
            value={draft}
            placeholder="Fix the health bar flicker below 20%…"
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
              Create and run
            </button>
            {running !== null && (
              <span {...cn("hint")}>A task is already running.</span>
            )}
          </div>
        </Modal>
      )}

      {open && (
        <TaskDetail
          task={open}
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
          // La validation ouvre la surface de commit : l'intégration est un
          // acte humain, et elle laisse une trace consultable.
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
            placeholder="Anything worth keeping. Ctrl+Enter to capture."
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
            Capture
          </button>
        </div>
      )}

      {/* Rien de tout ça n'a de sens en colonnes : la tâche et la capture
          appartiennent à l'atelier, et « Conversation » y bascule déjà. */}
      <footer {...cn("foot", { hidden: mode === "conversations" })}>
        <button {...cn(":btn", ":sm")} onClick={() => setPrompting(true)}>
          <Plus size={13} strokeWidth={1.75} />
          Task
        </button>
        <button
          {...cn(":btn", ":sm", capturing ? undefined : ":ghost")}
          onClick={() => setCapturing((v) => !v)}
        >
          <Crosshair size={13} strokeWidth={1.75} />
          Capture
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
              Workshop
            </>
          ) : (
            <>
              <MessageSquare size={13} strokeWidth={1.75} />
              Conversation
            </>
          )}
        </button>
      </footer>
    </div>
  );
}
