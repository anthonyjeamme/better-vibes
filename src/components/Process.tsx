import { useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, FileText, Workflow } from "lucide-react";
import getClassName from "../lib/classname";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import { openUrl } from "../lib/browser";
import {
  answersOf,
  attempt,
  byAge,
  inOrder,
  lastWork,
  needsHuman,
  over,
  pathsOf,
  refOf,
  stepOf,
  waysBack,
  type Input,
  type Place,
  type Process as Definition,
  type Ref,
  type Run,
  type Step,
} from "../lib/process";
import { providerName } from "../lib/providers";
import { useAgentStream, type Entry } from "../store/agentStream";
import { looking, raise, settleNeeds } from "../store/attention";
import {
  answerGate,
  filesOf,
  nudgeRun,
  placeOf,
  processOf,
  readText,
  reloadProcesses,
  retryRun,
  startProcess,
  stopRun,
  useProcesses,
  waitingOf,
  type Found,
  type Listed,
} from "../store/process";
import { Markdown } from "./Markdown";
import Select from "./Select";
import Stream from "./Stream";
import Shot, { refreshShots } from "./Shot";
import styles from "./Process.module.scss";

const cn = getClassName(styles);

/** La conversation en cours, avec son champ : c'est `Conversations` qui la dessine. */
type RenderTalk = (id: string, title: string) => ReactNode;

/** `accept-as-is` → « Accept as is » : les mots du YAML, sans leurs tirets. */
const human = (name: string) => {
  const s = name.replace(/[-_]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isImage = (path: string) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(path);
const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);
const isText = (path: string) => /\.(txt|log|json|jsonc|ya?ml|csv|toml|ini|[jt]sx?|css|html)$/i.test(path);

/**
 * **L'onglet d'un process** : de quoi en lancer un, puis la tâche lancée.
 *
 * Il ne mène rien : fermé, la tâche continue (voir `store/process`). On la
 * retrouve depuis un onglet neuf, dans la liste des tâches.
 */
export default function Process({
  tab,
  projectId,
  runId,
  visible,
  onRun,
  renderTalk,
}: {
  tab: string;
  projectId: string;
  runId: string;
  visible: boolean;
  onRun: (run: Run) => void;
  renderTalk: RenderTalk;
}) {
  const t = useT();
  const view = useProcesses(projectId);
  const run = view.runs.find((r) => r.id === runId);
  /** L'agent au travail attend une réponse : permission, question, formulaire. */
  const [asks, setAsks] = useState(false);
  const waiting = !!run && (needsHuman(run) || asks);

  // Comme une conversation qui attend une permission : l'onglet se signale,
  // sauf si on est déjà en train de le regarder.
  useEffect(() => {
    if (!waiting) settleNeeds(tab);
    else if (!(visible && looking())) raise(tab, "needs");
  }, [waiting, run?.step, tab, visible]);

  if (!runId) return <Launcher projectId={projectId} onRun={onRun} />;
  return (
    <div {...cn("Process")}>
      {run ? (
        <RunView projectId={projectId} run={run} visible={visible} renderTalk={renderTalk} onAsks={setAsks} />
      ) : (
        view.loaded && <p {...cn("hint")}>{t("process.unknown")}</p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------- lancer

/**
 * **La vue Process** : toutes les tâches du projet, d'où qu'elles aient été
 * lancées — l'écran, l'assistant, un agent —, et de quoi en lancer une.
 */
export function Board({ projectId, onRun }: { projectId: string; onRun: (run: Run) => void }) {
  return <Launcher projectId={projectId} onRun={onRun} board />;
}

/** La clé des tâches sans onglet dans `attention` : un seul signal pour toutes. */
const UNTABBED = "process:untabbed";
/** Ce qu'on a déjà signalé, par projet. Hors du composant : changer de vue le remonte. */
const known = new Map<string, string[]>();

/**
 * Prévient pour les tâches **sans onglet** : un onglet prévient pour la sienne,
 * mais une tâche lancée par l'assistant ou par un agent n'en a pas. Sonne quand
 * une de plus attend, une seule fois si plusieurs arrivent ensemble. N'affiche rien.
 */
export function RunAlerts({ projectId, tabbed, visible }: { projectId: string; tabbed: string[]; visible: boolean }) {
  const view = useProcesses(projectId);
  // Avec l'étape : la porte suivante d'une même tâche est une autre question.
  const waiting = waitingOf(view)
    .filter((r) => !tabbed.includes(r.id))
    .map((r) => `${r.id}/${r.step}/${r.talks.length}`)
    .sort()
    .join("\n");
  useEffect(() => {
    if (!waiting) {
      known.delete(projectId);
      return settleNeeds(UNTABBED);
    }
    // Un instant de répit : lancée depuis un onglet, une tâche y entre juste après.
    const soon = setTimeout(() => {
      const now = waiting.split("\n");
      const was = known.get(projectId) ?? [];
      known.set(projectId, now);
      if (now.every((w) => was.includes(w)) || (visible && looking())) return;
      settleNeeds(UNTABBED);
      raise(UNTABBED, "needs");
    }, 1000);
    return () => clearTimeout(soon);
  }, [projectId, waiting, visible]);
  return null;
}

function Launcher({
  projectId,
  onRun,
  board = false,
}: {
  projectId: string;
  onRun: (run: Run) => void;
  /** Dans la vue Process : les tâches d'abord. */
  board?: boolean;
}) {
  const t = useT();
  const view = useProcesses(projectId);
  const [picked, setPicked] = useState("");
  useEffect(() => void reloadProcesses(projectId), [projectId]);

  const chosen = view.processes.find((l) => l.dir === picked);
  const tasks = view.runs.length > 0 && (
    <section {...cn("section")}>
      <h3>{t("process.existing")}</h3>
      <div {...cn("list")}>
        {inOrder(view.runs, view.asks).map((r) => {
          const asks = !over(r) && view.asks.includes(r.id);
          const by = byWord(t, r);
          return (
            <button key={r.id} {...cn("choice")} onClick={() => onRun(r)}>
              <span {...cn("grow")}>
                {r.title}
                {by && <em>{by}</em>}
              </span>
              <span {...cn("state", { yours: needsHuman(r) || asks })}>
                {asks ? t("process.waiting") : stateWord(t, r)}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
  return (
    <div {...cn("Process")}>
      <div {...cn("page")}>
        {board && (
          <header {...cn("top")}>
            <h2>{t("process.title")}</h2>
          </header>
        )}
        {view.error && <p {...cn("error")}>{view.error}</p>}
        {view.where && view.processes.length === 0 && (
          <p {...cn("hint")}>{t("process.none", { where: view.where })}</p>
        )}
        {board && tasks}
        {board && view.processes.length > 0 && (
          <section {...cn("section")}>
            <h3>{t("process.launch")}</h3>
          </section>
        )}
        <div {...cn("list")}>
          {view.processes.map((l) => (
            <button
              key={l.dir}
              {...cn("choice", { on: l.dir === picked })}
              disabled={!l.process}
              onClick={() => setPicked(l.dir)}
            >
              <Workflow size={14} strokeWidth={1.75} />
              <span {...cn("grow")}>
                {l.process?.name ?? `${baseOf(l.dir)} — ${t("process.broken")}`}
                {l.error && <small>{l.error}</small>}
              </span>
            </button>
          ))}
        </div>
        {chosen?.process && (
          <Form key={chosen.dir} projectId={projectId} listed={chosen} onRun={onRun} />
        )}
        {!board && tasks}
      </div>
    </div>
  );
}

type T = ReturnType<typeof useT>;

/** Qui l'a lancée, quand ce n'est pas l'humain depuis l'écran. */
function byWord(t: T, r: Run): string {
  if (r.voice) return t("process.byAssistant");
  if (r.asker) return t("process.byAgent", { title: r.asker.title || r.asker.conversation });
  return "";
}

function stateWord(t: T, r: Run): string {
  if (r.phase === "done") return t("process.done");
  if (r.phase === "stopped") return t("process.stopped");
  if (r.blocked) return t("process.blocked");
  if (r.phase === "gate") return t("process.yours");
  return t("process.working");
}

function Form({
  projectId,
  listed,
  onRun,
}: {
  projectId: string;
  listed: Listed;
  onRun: (run: Run) => void;
}) {
  const t = useT();
  const p = listed.process!;
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const allowed = p.from.includes("human");
  const ready = p.inputs.every((i) => !i.required || values[i.name]?.trim());

  const go = async () => {
    setBusy(true);
    setError("");
    try {
      onRun(await startProcess(projectId, p.id, values, { from: "human" }));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <section {...cn("card")}>
      {p.inputs.map((i) => (
        <Field
          key={i.name}
          input={i}
          value={values[i.name] ?? ""}
          onChange={(v) => setValues((all) => ({ ...all, [i.name]: v }))}
        />
      ))}
      {!allowed && <p {...cn("hint")}>{t("process.humanOnly")}</p>}
      {error && <p {...cn("error")}>{error}</p>}
      <div {...cn("actions")}>
        <button {...cn(":btn", ":primary")} disabled={!allowed || !ready || busy} onClick={() => void go()}>
          {busy ? t("process.starting") : t("process.start")}
        </button>
      </div>
    </section>
  );
}

function Field({ input, value, onChange }: { input: Input; value: string; onChange: (v: string) => void }) {
  const t = useT();
  const none = { value: "", name: t("process.choose") };
  return (
    <div {...cn("field")}>
      <span>
        {human(input.name)}
        {input.required && <em> · {t("process.required")}</em>}
      </span>
      {input.choices.length > 0 ? (
        <Select
          value={value}
          options={[none, ...input.choices.map((c) => ({ value: c, name: c }))]}
          onPick={onChange}
        />
      ) : (
        <textarea
          rows={2}
          aria-label={human(input.name)}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

// ----------------------------------------------------------------- la tâche

/** Des fichiers relus tant qu'on les regarde : les agents écrivent sans prévenir. */
function useFiles(projectId: string, paths: string[], live: boolean, seq: string): Found[][] {
  const [found, setFound] = useState<Found[][]>([]);
  const key = paths.join("\n");
  useEffect(() => {
    let dead = false;
    const read = async () => {
      const next = key ? await filesOf(projectId, key.split("\n")).catch(() => null) : [];
      if (dead || !next) return;
      refreshShots(next.flat());
      setFound((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    };
    void read();
    if (!live) return () => void (dead = true);
    const h = window.setInterval(() => void read(), 4000);
    return () => {
      dead = true;
      window.clearInterval(h);
    };
  }, [projectId, key, live, seq]);
  return found;
}

/** Le modèle avec lequel chaque conversation tourne vraiment, d'après sa session. */
function useModels(projectId: string, seq: string): Record<string, { provider: string; model: string }> {
  const [models, setModels] = useState<Record<string, { provider: string; model: string }>>({});
  useEffect(() => {
    let dead = false;
    void invoke<Record<string, { provider: string; model: string }>>("agent_models", { projectId })
      .then((m) => !dead && setModels(m))
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [projectId, seq]);
  return models;
}

/**
 * Une tâche : ses étapes en haut, et dessous **seulement où elle en est**.
 *
 * Les essais d'avant, les rapports du vérificateur et les conversations sont
 * dans l'historique, replié : on vient ici pour décider ou pour voir ce qui se
 * passe, pas pour relire tout ce qui a mené là.
 */
function RunView({
  projectId,
  run,
  visible,
  renderTalk,
  onAsks,
}: {
  projectId: string;
  run: Run;
  visible: boolean;
  renderTalk: RenderTalk;
  onAsks: (on: boolean) => void;
}) {
  const t = useT();
  const [place, setPlace] = useState<Place | null>(null);
  const [error, setError] = useState("");
  const [sure, setSure] = useState(false);
  /** L'étape passée qu'on relit ; vide : l'étape en cours. */
  const [seen, setSeen] = useState("");
  /** La réponse qui ramène à une étape, choisie depuis celle-ci. */
  const [chosen, setChosen] = useState("");
  useEffect(() => {
    void placeOf(projectId)
      .then(setPlace)
      .catch((e) => setError(errorText(e)));
  }, [projectId, run.updated]);
  // La tâche a avancé : on revient à ce qui se passe.
  useEffect(() => {
    setSeen("");
    setChosen("");
  }, [run.step, run.phase]);

  const read = useMemo((): { p?: Definition; error: string } => {
    if (!place) return { error: "" };
    try {
      return { p: processOf(run, place), error: "" };
    } catch (e) {
      return { error: errorText(e) };
    }
  }, [place, run.files, run.process]);

  const act = (what: Promise<void>) => {
    setError("");
    void what.catch((e) => setError(errorText(e)));
  };

  const { p } = read;
  const working = !over(run) && run.phase !== "gate";
  const past = p && seen && seen !== run.step ? p.steps.find((s) => s.id === seen) : undefined;
  return (
    <div {...cn("page")}>
      <header {...cn("top")}>
        <h2>{run.title}</h2>
        <span {...cn("state", { yours: needsHuman(run) })}>
          {run.outcome ? t("process.outcome", { answer: human(run.outcome) }) : stateWord(t, run)}
        </span>
        {/* Même quand rien n'est signalé : un agent peut se figer sans finir son tour. */}
        {working && run.current && !run.blocked && (
          <button {...cn(":btn", ":sm")} onClick={() => act(retryRun(projectId, run.id))}>
            {t("process.retry")}
          </button>
        )}
        {!over(run) && (
          <button
            {...cn(":btn", ":sm", { ":danger": sure })}
            onBlur={() => setSure(false)}
            onClick={() => (sure ? act(stopRun(projectId, run.id)) : setSure(true))}
          >
            {sure ? t("process.stopSure") : t("process.stop")}
          </button>
        )}
      </header>
      {byWord(t, run) && <p {...cn("hint")}>{byWord(t, run)}</p>}
      {p && <Bar p={p} run={run} seen={past?.id ?? run.step} onSee={setSeen} />}
      {(error || read.error) && <p {...cn("error")}>{error || read.error}</p>}

      {past && p && place && (
        <PastStep
          projectId={projectId}
          run={run}
          p={p}
          place={place}
          step={past}
          visible={visible}
          onClose={() => setSeen("")}
          onBack={(answer) => {
            setChosen(answer);
            setSeen("");
          }}
        />
      )}

      {/* Gardé monté pendant qu'on relit une étape : ce qu'on écrivait dans la
          carte y est encore au retour. */}
      <div {...cn("current", { away: !!past })}>
        {run.blocked && (
          <section {...cn("card", "blocked")}>
            <h3>{t("process.blocked")}</h3>
            <p {...cn("said")}>{run.blocked}</p>
            <div {...cn("actions")}>
              {run.current && (
                <button {...cn(":btn")} onClick={() => act(nudgeRun(projectId, run.id))}>
                  {t("process.nudge")}
                </button>
              )}
              {working && (
                <button {...cn(":btn")} onClick={() => act(retryRun(projectId, run.id))}>
                  {t("process.retry")}
                </button>
              )}
            </div>
          </section>
        )}
        {p && place && run.phase === "gate" && (
          <GateCard
            // Une porte rouverte est une autre question : le texte repart à vide.
            key={`${run.step}-${run.talks.length}`}
            projectId={projectId}
            run={run}
            p={p}
            place={place}
            visible={visible}
            chosen={chosen}
          />
        )}
        {p && working && (
          <NowCard
            key={run.current ?? "none"}
            projectId={projectId}
            run={run}
            step={stepOf(p, run)}
            renderTalk={renderTalk}
            onAsks={onAsks}
          />
        )}
        {p && place && run.phase !== "gate" && (
          <Latest projectId={projectId} run={run} p={p} place={place} live={visible && working} />
        )}
      </div>

      {p && place && <History projectId={projectId} run={run} p={p} place={place} />}
    </div>
  );
}

/** Où en est une étape, du point de vue de la barre. */
type Mark = "past" | "now" | "next";

function Bar({
  p,
  run,
  seen,
  onSee,
}: {
  p: Definition;
  run: Run;
  seen: string;
  onSee: (step: string) => void;
}) {
  const at = p.steps.findIndex((s) => s.id === run.step);
  return (
    <ol {...cn("bar")}>
      {p.steps.map((s, i) => {
        const reached = run.talks.some((k) => k.step === s.id);
        const mark: Mark = i === at ? (run.phase === "done" ? "past" : "now") : i < at ? "past" : "next";
        // Une étape d'après où l'on est déjà allé se relit aussi : on a pu
        // revenir en arrière.
        const open = i === at || reached;
        return (
          <li key={s.id}>
            <button
              {...cn("stage", mark, { seen: s.id === seen, yours: mark === "now" && needsHuman(run) })}
              disabled={!open}
              aria-current={mark === "now" ? "step" : undefined}
              onClick={() => onSee(i === at ? "" : s.id)}
            >
              <i />
              <span>{s.name}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Ce qu'une étape a produit de plus récent, et ce qui restait d'avant. */
function useStepFiles(projectId: string, run: Run, place: Place, step: Step, live: boolean) {
  const wanted = Object.values(step.produces).flatMap((spec) => pathsOf(spec, place, run));
  const all = useFiles(projectId, wanted, live, run.updated).flat();
  const files = all.filter((f, k) => all.findIndex((x) => x.path === f.path) === k);
  return byAge(files, lastWork(run, step.id));
}

/** Le dernier rendu de l'étape en cours — jamais celui d'un essai d'avant. */
function Latest({
  projectId,
  run,
  p,
  place,
  live,
}: {
  projectId: string;
  run: Run;
  p: Definition;
  place: Place;
  live: boolean;
}) {
  const t = useT();
  const { now } = useStepFiles(projectId, run, place, stepOf(p, run), live);
  if (now.length === 0) return null;
  return (
    <section {...cn("section")}>
      <h3>{t("process.latest")}</h3>
      <Files projectId={projectId} files={now} brief />
    </section>
  );
}

function PastStep({
  projectId,
  run,
  p,
  place,
  step,
  visible,
  onClose,
  onBack,
}: {
  projectId: string;
  run: Run;
  p: Definition;
  place: Place;
  step: Step;
  visible: boolean;
  onClose: () => void;
  onBack: (answer: string) => void;
}) {
  const t = useT();
  const { now } = useStepFiles(projectId, run, place, step, visible);
  const back = waysBack(p, run)[step.id];
  const last = [...run.talks].reverse().find((k) => k.step === step.id && k.role === "work");
  return (
    <section {...cn("card")}>
      <h3>{step.name}</h3>
      {last?.summary && <Markdown projectId={projectId}>{last.summary}</Markdown>}
      {now.length > 0 ? (
        <Files projectId={projectId} files={now} brief />
      ) : (
        <p {...cn("hint")}>{t("process.nothing")}</p>
      )}
      <div {...cn("actions")}>
        {back && (
          <button {...cn(":btn")} onClick={() => onBack(back)}>
            {t("process.goBack")}
          </button>
        )}
        <button {...cn(":btn", ":primary")} onClick={onClose}>
          {t("process.toNow")}
        </button>
      </div>
    </section>
  );
}

/** Ce que l'agent est en train de faire, en une ligne. */
function doing(entries: Entry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "user") return "";
    if (e.kind === "agent" && e.text.trim()) return e.text.trim().split("\n").pop()!.slice(0, 200);
    if (e.kind === "tool") {
      const said = e.said || e.brief || e.title;
      if (said) return said.slice(0, 200);
    }
  }
  return "";
}

/** Ce qui tourne maintenant : qui, avec quel modèle, à quel essai. */
function NowCard({
  projectId,
  run,
  step,
  renderTalk,
  onAsks,
}: {
  projectId: string;
  run: Run;
  step: Step;
  renderTalk: RenderTalk;
  onAsks: (on: boolean) => void;
}) {
  const t = useT();
  const talk = run.talks.find((k) => k.id === run.current);
  const s = useAgentStream(run.current ?? "");
  const models = useModels(projectId, `${run.current ?? ""} ${run.updated}`);
  const asks = !!run.current && !!(s.permission || s.elicitation || s.ask);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    onAsks(asks);
    return () => onAsks(false);
  }, [asks, onAsks]);

  const model = run.current ? models[run.current] : undefined;
  const line = doing(s.entries);
  // Une demande de l'agent, ou un arrêt inexpliqué : la réponse se donne dans
  // sa conversation, donc on la montre sans attendre un clic.
  const shown = !!run.current && (open || asks || !!run.blocked);
  return (
    <section {...cn("card", { yellow: asks })}>
      <div {...cn("line")}>
        <h3>{talk && talk.role !== "work" ? t(`process.role.${talk.role}`, { step: step.name }) : step.name}</h3>
        {attempt(run) > 1 && <span {...cn("role")}>{t("process.attempt", { n: attempt(run) })}</span>}
        {model && <span {...cn("role")}>{modelWord(model)}</span>}
        <span {...cn("grow")} />
        {!run.blocked && (
          <span {...cn("state", { yours: asks, busy: !asks && !!run.current })}>
            {asks ? t("process.waiting") : run.current ? t("process.working") : t("process.preparing")}
          </span>
        )}
      </div>
      {!shown && line && <p {...cn("doing")}>{line}</p>}
      {run.current && !asks && !run.blocked && (
        <Fold open={open} onToggle={() => setOpen((v) => !v)} label={t("process.talk")} />
      )}
      {shown && <div {...cn("live")}>{renderTalk(run.current!, step.name)}</div>}
    </section>
  );
}

const modelWord = (m: { provider: string; model: string }) => `${providerName(m.provider)} · ${m.model}`;

function Fold({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button {...cn("talk")} aria-expanded={open} onClick={onToggle}>
      {open ? <ChevronDown size={12} strokeWidth={1.75} /> : <ChevronRight size={12} strokeWidth={1.75} />}
      {label}
    </button>
  );
}

/**
 * Tout ce qui a mené là, replié : les conversations finies, avec ce qu'elles
 * ont rendu, et les fichiers des essais d'avant.
 */
function History({ projectId, run, p, place }: { projectId: string; run: Run; p: Definition; place: Place }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const done = run.talks.filter((k) => k.id !== run.current);
  if (done.length === 0) return null;
  return (
    <section {...cn("section")}>
      <Fold
        open={open}
        onToggle={() => setOpen((v) => !v)}
        label={t("process.history", { count: done.length })}
      />
      {open && <HistoryList projectId={projectId} run={run} p={p} place={place} done={done} />}
    </section>
  );
}

function HistoryList({
  projectId,
  run,
  p,
  place,
  done,
}: {
  projectId: string;
  run: Run;
  p: Definition;
  place: Place;
  done: Run["talks"];
}) {
  const t = useT();
  const models = useModels(projectId, run.updated);
  /** Un seul fil déplié : ils sont longs. */
  const [read, setRead] = useState("");
  return (
    <>
      {Object.keys(run.inputs).length > 0 && (
        <dl {...cn("inputs")}>
          {Object.entries(run.inputs).map(([k, v]) => (
            <div key={k}>
              <dt>{human(k)}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <ol {...cn("trail")}>
        {[...done].reverse().map((k) => {
          const name = p.steps.find((s) => s.id === k.step)?.name ?? k.step;
          return (
            <li key={k.id}>
              <button {...cn("line", "entry")} aria-expanded={read === k.id} onClick={() => setRead((r) => (r === k.id ? "" : k.id))}>
                <strong>{k.role === "work" ? name : t(`process.role.${k.role}`, { step: name })}</strong>
                {k.attempt > 1 && <span {...cn("role")}>{t("process.attempt", { n: k.attempt })}</span>}
                {models[k.id] && <span {...cn("role")}>{modelWord(models[k.id])}</span>}
              </button>
              {k.summary && read !== k.id && <p {...cn("doing")}>{k.summary}</p>}
              {read === k.id && <Transcript projectId={projectId} talk={k.id} />}
            </li>
          );
        })}
      </ol>
      {p.steps.map((s) => (
        <OldFiles key={s.id} projectId={projectId} run={run} place={place} step={s} />
      ))}
    </>
  );
}

function OldFiles({ projectId, run, place, step }: { projectId: string; run: Run; place: Place; step: Step }) {
  const t = useT();
  const { old } = useStepFiles(projectId, run, place, step, false);
  if (old.length === 0) return null;
  return (
    <div {...cn("shown")}>
      <h4>{t("process.oldFiles", { step: step.name })}</h4>
      <Files projectId={projectId} files={old} />
    </div>
  );
}

/** Une conversation finie, relue du disque : pas d'agent à réveiller pour ça. */
function Transcript({ projectId, talk }: { projectId: string; talk: string }) {
  const t = useT();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  useEffect(() => {
    let dead = false;
    void invoke<Entry[]>("transcript_read", { projectId, conversation: talk })
      .then((e) => !dead && setEntries(e))
      .catch(() => !dead && setEntries([]));
    return () => {
      dead = true;
    };
  }, [projectId, talk]);
  if (!entries) return null;
  return (
    <div {...cn("body")}>
      {entries.length > 0 ? (
        <Stream conversation={talk} entries={entries} projectId={projectId} />
      ) : (
        <p {...cn("hint")}>{t("process.nothing")}</p>
      )}
    </div>
  );
}

// -------------------------------------------------------------- les fichiers

/** Ce qu'on montre d'un rendu avant « tout voir » : images, puis autres fichiers. */
const BRIEF = { images: 4, others: 3 };

/**
 * Images en vignettes, textes à déplier, le reste par son nom.
 *
 * `brief` : les premiers seulement — une étape peut déposer trente fichiers de
 * mesure à côté de son vrai livrable, que le process déclare en premier.
 */
function Files({
  projectId,
  files,
  open = false,
  brief = false,
}: {
  projectId: string;
  files: Found[];
  open?: boolean;
  brief?: boolean;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const cut = brief && !all;
  const images = files.filter((f) => isImage(f.path)).slice(0, cut ? BRIEF.images : undefined);
  const others = files.filter((f) => !isImage(f.path)).slice(0, cut ? BRIEF.others : undefined);
  const more = brief && (all || images.length + others.length < files.length);
  if (files.length === 0) return null;
  return (
    <div {...cn("files")}>
      {images.length > 0 && (
        <div {...cn("gallery")}>
          {images.map((f) => (
            <figure key={`${f.path}#${f.stamp}`}>
              <Shot path={f.path} projectId={projectId} />
              <figcaption>{baseOf(f.path)}</figcaption>
            </figure>
          ))}
        </div>
      )}
      {others.map((f) =>
        isMarkdown(f.path) || isText(f.path) ? (
          <TextFile key={f.path} projectId={projectId} file={f} start={open} />
        ) : (
          <code key={f.path} {...cn("path")}>
            {f.path}
          </code>
        )
      )}
      {more && (
        <Fold open={all} onToggle={() => setAll((v) => !v)} label={t("process.allFiles", { count: files.length })} />
      )}
    </div>
  );
}

function TextFile({ projectId, file, start }: { projectId: string; file: Found; start: boolean }) {
  const [open, setOpen] = useState(start);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let dead = false;
    void readText(projectId, file.path)
      .then((s) => !dead && setText(s ?? ""))
      .catch((e) => !dead && setText(errorText(e)));
    return () => {
      dead = true;
    };
  }, [projectId, file.path, file.stamp, open]);
  return (
    <div {...cn("text")}>
      <button {...cn("talk")} title={file.path} onClick={() => setOpen((v) => !v)}>
        <FileText size={11} strokeWidth={1.75} />
        {baseOf(file.path)}
      </button>
      {open && text !== null && (
        <div {...cn("body")}>
          {isMarkdown(file.path) ? <Markdown projectId={projectId}>{text}</Markdown> : <pre>{text}</pre>}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------ la carte de retour

function GateCard({
  projectId,
  run,
  p,
  place,
  visible,
  chosen,
}: {
  projectId: string;
  run: Run;
  p: Definition;
  place: Place;
  visible: boolean;
  /** Une réponse choisie ailleurs : « revenir à cette étape ». */
  chosen: string;
}) {
  const t = useT();
  const { shows, question, answers } = answersOf(p, run);
  const refs: Ref[] = shows.map((s) => refOf(p, run, place, s));
  const found = useFiles(projectId, refs.flatMap((r) => r.paths), visible, run.updated);
  /** La réponse choisie, quand elle demande d'écrire quelque chose. */
  const [writing, setWriting] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (chosen) setWriting(chosen);
  }, [chosen]);
  // Choisie depuis la barre, une réponse se confirme toujours ici, même sans
  // rien à écrire : ce clic-là ne doit pas relancer un agent.
  const asked = answers.find((a) => a.name === writing);
  const last = [...run.talks].reverse().find((k) => k.step === run.step && k.role !== "after");

  const send = async (name: string, said: string) => {
    setBusy(true);
    setError("");
    try {
      await answerGate(projectId, run.id, name, said);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };

  let from = 0;
  return (
    <section {...cn("card", "gate")}>
      <h3>{question || stepOf(p, run).name}</h3>
      {run.exhausted && (
        <>
          <p {...cn("said")}>{t("process.exhausted", { n: run.fails[run.step] ?? 0 })}</p>
          {run.feedback?.text && <Markdown projectId={projectId}>{run.feedback.text}</Markdown>}
        </>
      )}
      {!run.exhausted && last?.summary && <Markdown projectId={projectId}>{last.summary}</Markdown>}
      {refs.map((r) => {
        const { now, old } = byAge(
          found.slice(from, (from += r.paths.length)).flat(),
          lastWork(run, r.label.split(".")[0])
        );
        // Rien de neuf : l'agent n'a peut-être rien eu à réécrire. On montre
        // ce qu'il y a plutôt qu'une carte vide.
        const files = now.length > 0 ? now : old;
        if (r.optional && !r.value && files.length === 0) return null;
        return (
          <div key={r.label} {...cn("shown")}>
            <h4>{human(r.label.split("/").pop()!.replace(/\./g, " · "))}</h4>
            {r.value !== undefined ? (
              r.value !== r.label && <p {...cn("said")}>{r.value}</p>
            ) : files.length > 0 ? (
              <Files projectId={projectId} files={files} open />
            ) : (
              <p {...cn("hint")}>{t("process.nothing")}</p>
            )}
          </div>
        );
      })}
      {run.worktree?.server && run.worktree.port && (
        <button
          {...cn("talk")}
          onClick={() => void openUrl(projectId, `http://localhost:${run.worktree!.port}`)}
        >
          http://localhost:{run.worktree.port}
        </button>
      )}

      {asked ? (
        <>
          <label {...cn("field")}>
            <span>
              {human(asked.name)}
              {asked.asks && ` · ${human(asked.asks)}`}
              {asked.asks && !asked.optional && <em> · {t("process.required")}</em>}
            </span>
            {asked.asks && (
              <textarea rows={4} autoFocus value={text} onChange={(e) => setText(e.target.value)} />
            )}
          </label>
          <div {...cn("actions")}>
            <button {...cn(":btn")} disabled={busy} onClick={() => setWriting("")}>
              {t("process.back")}
            </button>
            <button
              {...cn(":btn", ":primary")}
              disabled={busy || (!!asked.asks && !asked.optional && !text.trim())}
              onClick={() => void send(asked.name, asked.asks ? text : "")}
            >
              {t("process.send")}
            </button>
          </div>
        </>
      ) : (
        <div {...cn("actions")}>
          {answers.map((a) => (
            <button
              key={a.name}
              {...cn(":btn")}
              disabled={busy}
              onClick={() => (a.asks ? setWriting(a.name) : void send(a.name, ""))}
            >
              {human(a.name)}
            </button>
          ))}
        </div>
      )}
      {error && <p {...cn("error")}>{error}</p>}
    </section>
  );
}
