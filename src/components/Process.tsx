import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, Circle, CircleDot, CircleStop, FileText, MessageSquare, Workflow } from "lucide-react";
import getClassName from "../lib/classname";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import { openUrl } from "../lib/browser";
import {
  answersOf,
  attempt,
  needsHuman,
  over,
  pathsOf,
  refOf,
  stepOf,
  type Input,
  type Place,
  type Process as Definition,
  type Ref,
  type Run,
  type Step,
} from "../lib/process";
import { useAgentTurn } from "../store/agentStream";
import { looking, raise, settleNeeds } from "../store/attention";
import { openConversation } from "../store/openConversation";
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
  type Found,
  type Listed,
} from "../store/process";
import { Markdown } from "./Markdown";
import Select from "./Select";
import Shot, { refreshShots } from "./Shot";
import styles from "./Process.module.scss";

const cn = getClassName(styles);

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
}: {
  tab: string;
  projectId: string;
  runId: string;
  visible: boolean;
  onRun: (run: Run) => void;
}) {
  const t = useT();
  const view = useProcesses(projectId);
  const run = view.runs.find((r) => r.id === runId);
  const waiting = !!run && needsHuman(run);

  // Comme une conversation qui attend une permission : l'onglet se signale,
  // sauf si on est déjà en train de le regarder.
  useEffect(() => {
    if (!waiting) settleNeeds(tab);
    else if (!(visible && looking())) raise(tab, "needs");
  }, [waiting, run?.step, tab, visible]);

  if (!runId) return <Launcher tab={tab} projectId={projectId} onRun={onRun} />;
  return (
    <div {...cn("Process")}>
      {run ? (
        <RunView projectId={projectId} run={run} visible={visible} />
      ) : (
        view.loaded && <p {...cn("hint")}>{t("process.unknown")}</p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------- lancer

function Launcher({
  tab,
  projectId,
  onRun,
}: {
  tab: string;
  projectId: string;
  onRun: (run: Run) => void;
}) {
  const t = useT();
  const view = useProcesses(projectId);
  const [picked, setPicked] = useState("");
  useEffect(() => void reloadProcesses(projectId), [projectId]);

  const chosen = view.processes.find((l) => l.dir === picked);
  return (
    <div {...cn("Process")}>
      <div {...cn("page")}>
        {view.error && <p {...cn("error")}>{view.error}</p>}
        {view.where && view.processes.length === 0 && (
          <p {...cn("hint")}>{t("process.none", { where: view.where })}</p>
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
          <Form key={chosen.dir} tab={tab} projectId={projectId} listed={chosen} onRun={onRun} />
        )}
        {view.runs.length > 0 && (
          <section {...cn("section")}>
            <h3>{t("process.existing")}</h3>
            <div {...cn("list")}>
              {view.runs.map((r) => (
                <button key={r.id} {...cn("choice")} onClick={() => onRun(r)}>
                  <span {...cn("grow")}>{r.title}</span>
                  <span {...cn("state", { yours: needsHuman(r) })}>{stateWord(t, r)}</span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

type T = ReturnType<typeof useT>;

function stateWord(t: T, r: Run): string {
  if (r.phase === "done") return t("process.done");
  if (r.phase === "stopped") return t("process.stopped");
  if (r.blocked) return t("process.blocked");
  if (r.phase === "gate") return t("process.yours");
  return t("process.working");
}

function Form({
  tab,
  projectId,
  listed,
  onRun,
}: {
  tab: string;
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
      onRun(await startProcess(projectId, p.id, values, { from: "human", tab }));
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

function RunView({ projectId, run, visible }: { projectId: string; run: Run; visible: boolean }) {
  const t = useT();
  const [place, setPlace] = useState<Place | null>(null);
  const [error, setError] = useState("");
  const [sure, setSure] = useState(false);
  useEffect(() => {
    void placeOf(projectId)
      .then(setPlace)
      .catch((e) => setError(errorText(e)));
  }, [projectId, run.updated]);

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
      <dl {...cn("inputs")}>
        {Object.entries(run.inputs).map(([k, v]) => (
          <div key={k}>
            <dt>{human(k)}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {(error || read.error) && <p {...cn("error")}>{error || read.error}</p>}

      {run.blocked && (
        <section {...cn("card", "blocked")}>
          <h3>{t("process.blocked")}</h3>
          <p {...cn("said")}>{run.blocked}</p>
          <div {...cn("actions")}>
            {run.current && (
              <>
                <button {...cn(":btn")} onClick={() => openConversation(run.current!)}>
                  {t("process.open")}
                </button>
                <button {...cn(":btn")} onClick={() => act(nudgeRun(projectId, run.id))}>
                  {t("process.nudge")}
                </button>
              </>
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
        />
      )}

      {p && place && <Steps projectId={projectId} run={run} p={p} place={place} live={visible && working} />}
    </div>
  );
}

function Steps({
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
  const at = p.steps.findIndex((s) => s.id === run.step);
  // À plat, parce que le disque se lit en un appel ; chaque étape reprend sa part.
  const wanted = p.steps.map((s) => Object.values(s.produces).flatMap((spec) => pathsOf(spec, place, run)));
  const found = useFiles(projectId, wanted.flat(), live, run.updated);
  let from = 0;
  return (
    <ol {...cn("steps")}>
      {p.steps.map((s, i) => {
        const mine = found.slice(from, (from += wanted[i].length)).flat();
        const files = mine.filter((f, k) => mine.findIndex((x) => x.path === f.path) === k);
        const state = run.phase === "done" || i < at ? "past" : i > at ? "next" : over(run) ? "stopped" : "now";
        return (
          <StepRow key={s.id} projectId={projectId} run={run} step={s} state={state} files={files} />
        );
      })}
    </ol>
  );
}

function StepRow({
  projectId,
  run,
  step,
  state,
  files,
}: {
  projectId: string;
  run: Run;
  step: Step;
  state: "past" | "now" | "next" | "stopped";
  files: Found[];
}) {
  const t = useT();
  const talks = run.talks.filter((k) => k.step === step.id);
  // Une étape d'après la porte peut finir le process sans qu'on y soit passé.
  const reached = talks.length > 0 || state === "now";
  const icon: ReactNode =
    state === "now" ? (
      <CircleDot size={14} strokeWidth={2} />
    ) : state === "stopped" ? (
      <CircleStop size={14} strokeWidth={2} />
    ) : state === "past" && reached ? (
      <Check size={14} strokeWidth={2} />
    ) : (
      <Circle size={14} strokeWidth={1.5} />
    );
  return (
    <li {...cn("step", { now: state === "now", next: state === "next" || !reached })}>
      <div {...cn("line")}>
        {icon}
        <strong>{step.name}</strong>
        {step.role && <span {...cn("role")}>{step.role}</span>}
        {(run.fails[step.id] ?? 0) > 0 && state === "now" && !run.exhausted && (
          <span {...cn("role")}>{t("process.attempt", { n: attempt(run, step.id) })}</span>
        )}
        <span {...cn("grow")} />
        {state === "now" &&
          (run.phase === "gate" || run.blocked ? (
            <span {...cn("state", "yours")}>{stateWord(t, run)}</span>
          ) : run.current ? (
            <Working talk={run.current} />
          ) : (
            <span {...cn("state")}>{t("process.preparing")}</span>
          ))}
      </div>
      {talks.length > 0 && (
        <div {...cn("talks")}>
          {talks.map((k) => (
            <button key={k.id} {...cn("talk")} title={k.summary} onClick={() => openConversation(k.id)}>
              <MessageSquare size={11} strokeWidth={1.75} />
              {k.role === "work" ? step.name : t(`process.role.${k.role}`, { step: step.name })}
              {k.attempt > 1 && ` · ${t("process.attempt", { n: k.attempt })}`}
            </button>
          ))}
        </div>
      )}
      {/* À la porte, la carte au-dessus montre déjà ce qu'il faut regarder. */}
      {!(state === "now" && run.phase === "gate") && <Files projectId={projectId} files={files} />}
    </li>
  );
}

/** Qui travaille, et s'il est arrêté sur une permission. Un clic y mène. */
function Working({ talk }: { talk: string }) {
  const t = useT();
  const s = useAgentTurn(talk);
  const asks = !!(s.permission || s.elicitation);
  return (
    <button {...cn("state", { yours: asks, busy: !asks })} onClick={() => openConversation(talk)}>
      {asks ? t("process.waiting") : t("process.working")}
    </button>
  );
}

// -------------------------------------------------------------- les fichiers

/** Images en vignettes, textes à déplier, le reste par son nom. */
function Files({ projectId, files, open = false }: { projectId: string; files: Found[]; open?: boolean }) {
  const images = files.filter((f) => isImage(f.path));
  const others = files.filter((f) => !isImage(f.path));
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
}: {
  projectId: string;
  run: Run;
  p: Definition;
  place: Place;
  visible: boolean;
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
        const files = found.slice(from, (from += r.paths.length)).flat();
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
              {human(asked.name)} · {human(asked.asks)}
              {!asked.optional && <em> · {t("process.required")}</em>}
            </span>
            <textarea rows={4} autoFocus value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <div {...cn("actions")}>
            <button {...cn(":btn")} disabled={busy} onClick={() => setWriting("")}>
              {t("process.back")}
            </button>
            <button
              {...cn(":btn", ":primary")}
              disabled={busy || (!asked.optional && !text.trim())}
              onClick={() => void send(asked.name, text)}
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
