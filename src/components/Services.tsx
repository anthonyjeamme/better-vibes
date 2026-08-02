import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  ChevronRight,
  Copy,
  CopyPlus,
  FileKey,
  Globe,
  Inbox,
  MessageCircleQuestion,
  PackageOpen,
  Pencil,
  Play,
  Plus,
  RotateCw,
  ScanSearch,
  ScrollText,
  Square,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { useFold } from "../lib/fold";
import { subscribe } from "../lib/subscribe";
import AskPanel from "./AskPanel";
import ContextMenu, { type ContextMenuItem } from "./ContextMenu";
import EnvEdit from "./EnvEdit";
import Modal from "./Modal";
import ServiceEdit from "./ServiceEdit";
import StatusDot, { type Status } from "./StatusDot";
import styles from "./Services.module.scss";

const cn = getClassName(styles);

export interface Service {
  id: string;
  name: string;
  dir: string;
  command: string;
  port: number | null;
  description: string;
  /**
   * `service` runs until stopped and succeeds when its port answers. The
   * other two finish, and succeed with a zero exit code — but a `build`
   * **leaves something behind** that you use afterwards, where a `check`
   * leaves only an answer.
   */
  kind: "service" | "build" | "check";
  /** Exclusive resources: two things sharing one serialise. */
  locks: string[];
}

/**
 * What a start gave. **A refusal isn't an error**: “it's already running” and
 * “the resource is taken” are states we show, not failures to throw into a red
 * banner.
 */
type Start =
  | { outcome: "started" }
  | { outcome: "alreadyRunning" }
  | { outcome: "blocked"; lock: string; byId: string; byName: string; since: number };

interface StatusRow {
  id: string;
  running: boolean;
  pid: number | null;
  startedAt: number | null;
  lastExit: number | null;
  /** null = undeterminable (no known port), false = starting, true = ready. */
  ready: boolean | null;
  /** Port read from the service's output, when it wasn't declared. */
  detectedPort: number | null;
}

/**
 * The single authority on what is running.
 * Service definitions live in `.better-vibes/services.json`, versioned with
 * the project. The analysis only **proposes**: nothing is saved until the
 * human has promoted it.
 */
export default function Services({ projectId }: { projectId: string }) {
  const t = useT();
  const [services, setServices] = useState<Service[]>([]);
  const [status, setStatus] = useState<Record<string, StatusRow>>({});
  const [proposals, setProposals] = useState<Service[] | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [foundNothing, setFoundNothing] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [installs, setInstalls] = useState<Record<string, Service | null>>({});
  const [logsOf, setLogsOf] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [asking, setAsking] = useState<Service | null>(null);
  const poll = useRef<number | undefined>(undefined);

  // `installs` is read AND written by the refresh. Making it a dependency would
  // recreate the function on every pass, so restart the effect that
  // subscribes — unsubscribing in a loop and ghost listeners. So it goes
  // through a ref, never through a dependency.
  const installsRef = useRef<Record<string, Service | null>>({});

  const refreshStatus = useCallback(
    async (list: Service[]) => {
      if (list.length === 0) return setStatus({});

      // Installs in progress are services like any other: we query their state
      // at the same time.
      const plans = Object.values(installsRef.current).filter(
        Boolean
      ) as Service[];
      const res = await invoke<StatusRow[]>("services_status", {
        projectId,
        services: [...list, ...plans],
      });
      setStatus(Object.fromEntries(res.map((s) => [s.id, s])));

      // A `node_modules` can appear (install finished) or disappear.
      const next: Record<string, Service | null> = {};
      for (const s of list) {
        next[s.id] = await invoke<Service | null>("service_install_plan", {
          projectId,
          service: s,
        });
      }
      installsRef.current = next;
      setInstalls(next);
    },
    [projectId]
  );

  useEffect(() => {
    let alive = true;
    invoke<Service[]>("services_read", { projectId })
      .then((list) => {
        if (!alive) return;
        setServices(list);
        void refreshStatus(list);
      })
      .catch((e) => setError(String(e)));
    return () => {
      alive = false;
    };
  }, [projectId, refreshStatus]);

  // A service can die on its own: we observe rather than assume.
  useEffect(() => {
    poll.current = window.setInterval(() => void refreshStatus(services), 2500);
    const stop = subscribe(
      listen("service://ended", () => void refreshStatus(services))
    );
    return () => {
      window.clearInterval(poll.current);
      stop();
    };
  }, [services, refreshStatus]);

  const persist = async (list: Service[]) => {
    setServices(list);
    await invoke("services_write", { projectId, services: list });
    void refreshStatus(list);
  };

  const analyze = async () => {
    setAnalyzing(true);
    setError(null);
    setModalOpen(false);
    try {
      const found = await invoke<Service[]>("services_analyze", { projectId });
      const known = new Set(services.map((s) => s.id));
      // We distinguish “nothing launchable” from “nothing new”: they aren't the
      // same diagnosis.
      setFoundNothing(found.length === 0);
      setProposals(found.filter((s) => !known.has(s.id)));
    } catch (e) {
      setError(String(e));
    } finally {
      setAnalyzing(false);
    }
  };

  /**
   * What prevents a start, by identifier. It lives next to the service
   * concerned and not in the error banner: “the build holds `target`” isn't a
   * failure, it's a one-place queue — and it must be read where you just
   * clicked.
   */
  const [blocked, setBlocked] = useState<Record<string, Start | null>>({});

  const start = async (s: Service) => {
    setError(null);
    setBlocked((b) => ({ ...b, [s.id]: null }));
    try {
      const out = await invoke<Start>("service_start", {
        projectId,
        service: s,
      });
      if (out.outcome !== "started") {
        setBlocked((b) => ({ ...b, [s.id]: out }));
      }
    } catch (e) {
      setError(String(e));
    }
    void refreshStatus(services);
  };

  const stop = async (id: string) => {
    await invoke("service_stop", { projectId, serviceId: id });
    void refreshStatus(services);
  };

  /**
   * Double-click: open the service.
   *
   * We don't classify “web / not web” — we observe, as for the port. We start
   * it if needed, then watch for a port that answers. If one appears we open
   * the page; otherwise the service is simply started, and that's all there
   * was to do.
   */
  const openService = async (s: Service) => {
    const before = status[s.id];
    const wasRunning = before?.running ?? false;
    const knownPort = s.port ?? before?.detectedPort ?? null;

    if (!wasRunning) await start(s);
    // Already running and with no port: there is nothing to open.
    if (wasRunning && !knownPort) return;

    const deadline = Date.now() + 20_000;
    for (;;) {
      const [row] = await invoke<StatusRow[]>("services_status", {
        projectId,
        services: [s],
      });
      const port = s.port ?? row?.detectedPort ?? null;
      // Alive isn't enough: we only open when the port answers.
      if (port && row?.ready !== false) {
        const url = `http://localhost:${port}`;
        // Where to open is a preference, not an obvious answer: some want their
        // extensions and their sessions, others the annotatable preview.
        const where = await invoke<Record<string, string>>("settings_read", {
          projectId,
        }).catch(() => ({}) as Record<string, string>);

        if (where.browser === "external") {
          await invoke("open_external", { url });
        } else {
          await invoke("open_preview", { url, title: s.name, projectId });
        }
        return;
      }
      if (!row?.running || Date.now() > deadline) return;
      await new Promise((r) => setTimeout(r, 400));
    }
  };

  const openLogs = async (id: string) => {
    if (logsOf === id) return setLogsOf(null);
    setLogsOf(id);
    setLogs(await invoke<string[]>("service_logs", { projectId, serviceId: id }));
  };

  const [open, toggleFold] = useFold(`services:${projectId}`);

  const of = (k: Service["kind"]) => services.filter((s) => s.kind === k);

  /**
   * We only look at one nature at a time.
   *
   * Stacked, the three drowned each other: you open your servers twenty times
   * a day, your builds now and then, and your checks almost never — agents are
   * the ones running those. A strip of three buttons puts the most frequent to
   * hand and leaves the others **one click away**, in the same place, always.
   *
   * **Filtering isn't hiding.** The charter forbids shortening a list in the
   * human's place (§4); what is forbidden is removing access. Here the three
   * natures are permanently visible and the human chooses what to look at. The
   * choice is remembered per project: you reopen where you left off (§7).
   *
   * No counter on the buttons: a number that hardly ever changes teaches
   * nothing and gets re-read at every glance. An empty nature already shows —
   * its button is off.
   */
  const TABS = [
    ["service", "services.tabDev"],
    ["build", "services.tabBuild"],
    ["check", "services.tabCheck"],
  ] as const;

  const [tab, setTab] = useState<Service["kind"]>(
    () =>
      (localStorage.getItem(`services:tab:${projectId}`) as Service["kind"]) ??
      "service"
  );
  const choose = (k: Service["kind"]) => {
    setTab(k);
    localStorage.setItem(`services:tab:${projectId}`, k);
  };

  // The remembered choice may point at a nature that no longer exists — a
  // deleted build, a project that never had checks. We fall back on the servers
  // rather than show an empty column for no visible reason.
  const shown = of(tab).length > 0 || services.length === 0 ? tab : "service";

  /** What you can do with a service, gathered in one place. */
  const [editing, setEditing] = useState<Service | null>(null);
  /**
   * The folder whose variables we edit — not the service.
   *
   * Three services can share a `dir`, so a single `.env`: attaching them to
   * their caller would open the same file from three entries, and allow two
   * concurrent edits of the same content.
   */
  const [envDir, setEnvDir] = useState<string | null>(null);

  const upsert = (s: Service) =>
    void persist(
      services.some((x) => x.id === s.id)
        ? services.map((x) => (x.id === s.id ? s : x))
        : [...services, s]
    );

  /**
   * Deleting stops first.
   *
   * Removing the definition of something that is running would leave a live
   * process nothing names any more: neither the interface nor the supervisor
   * would know how to stop it, and it would squat its port until the
   * application closes. It's the kind of orphan we've paid for three times.
   */
  const remove = async (s: Service) => {
    if (status[s.id]?.running) await stop(s.id);
    void persist(services.filter((x) => x.id !== s.id));
  };

  const menuFor = (
    s: Service,
    running: boolean,
    port: number | null
  ): ContextMenuItem[] => {
    const task = s.kind !== "service";
    const items: ContextMenuItem[] = [
      running
        ? {
            label: t("services.stop"),
            icon: <Square size={13} strokeWidth={2} />,
            onSelect: () => void stop(s.id),
          }
        : {
            label: t(task ? "services.run" : "services.start"),
            icon: <Play size={13} strokeWidth={2} />,
            onSelect: () => void start(s),
          },
    ];

    // Restart existed only for the agent, over MCP. Yet a service you've just
    // reconfigured gets restarted all the time.
    if (running && !task) {
      items.push({
        label: t("services.restart"),
        icon: <RotateCw size={13} strokeWidth={1.75} />,
        onSelect: async () => {
          await stop(s.id);
          await start(s);
        },
      });
    }

    items.push({
      label: t(logsOf === s.id ? "services.hideOutput" : "services.viewOutput"),
      icon: <ScrollText size={13} strokeWidth={1.75} />,
      onSelect: () => void openLogs(s.id),
    });

    if (port && running) {
      items.push({
        label: t("services.open", { port }),
        icon: <Globe size={13} strokeWidth={1.75} />,
        onSelect: () =>
          void invoke("open_preview", {
            url: `http://localhost:${port}`,
            title: s.name,
            projectId,
          }),
      });
    }

    items.push("separator");
    items.push({
      label: t("services.environment"),
      icon: <FileKey size={13} strokeWidth={1.75} />,
      onSelect: () => setEnvDir(s.dir ?? ""),
    });
    items.push({
      // What we'll never be able to do in your place: paste it into a terminal.
      label: t("services.copyCommand"),
      icon: <Copy size={13} strokeWidth={1.75} />,
      onSelect: () => void navigator.clipboard.writeText(s.command),
    });
    items.push({
      // A variant — `cargo build --release` next to `cargo build` — is quick to
      // declare when you don't have to retype nature, folder and locks.
      label: t("services.duplicate"),
      icon: <CopyPlus size={13} strokeWidth={1.75} />,
      onSelect: () => setEditing({ ...s, id: "", name: `${s.name} (copie)` }),
    });
    items.push({
      label: t("common.edit"),
      icon: <Pencil size={13} strokeWidth={1.75} />,
      onSelect: () => setEditing(s),
    });

    items.push("separator");
    items.push({
      label: t("common.delete"),
      icon: <Trash2 size={13} strokeWidth={1.75} />,
      danger: true,
      onSelect: () => void remove(s),
    });

    return items;
  };

  /**
   * A service's block. Extracted from the loop because there are now three
   * lists to render — saying it three times would make them diverge on the
   * first change.
   */
  const card = (s: Service) => {
          const st = status[s.id];
          const running = st?.running ?? false;
          // The only question the mechanics ask: does it finish?
          const task = s.kind !== "service";
          // Alive ≠ ready: a started process is useless until its port answers.
          // A task has no “ready” — it runs, then it finishes.
          const starting = !task && running && st?.ready === false;
          // **A finished task isn't a stopped service.** Its exit code is its
          // result: 0 reads as a success, not as rest. `lastExit` can be 0,
          // which is falsy in JS — hence the explicit tests rather than a
          // truthiness shortcut.
          const state: Status = running
            ? task || starting
              ? "wait"
              : "on"
            : task && st?.lastExit === 0
              ? "on"
              : st?.lastExit != null && st.lastExit !== 0
                ? "err"
                : "off";
          // The observed port is a fact, the declared one only an intention:
          // same order as when probing, or we show a wrong address.
          const port = task ? null : (st?.detectedPort ?? s.port ?? null);
          const stuck = blocked[s.id];

          return (
            <ContextMenu key={s.id} options={menuFor(s, running, port)}>
            <div {...cn("service", { live: running })}>
              {/* The state leaves the title's neighbourhood for the margin: it
                  qualifies the whole block, not its name.
                  And the action takes exactly the state's place: at rest you
                  read what it is, on hover you can change it. One place to
                  look, one place to click. */}
              <button
                {...cn("gutter", { on: running })}
                title={
                  running
                    ? task
                      ? "Stop"
                      : "Stop"
                    : task
                      ? "Run"
                      : "Start"
                }
                onClick={() => (running ? void stop(s.id) : void start(s))}
              >
                <span {...cn("dot")}>
                  <StatusDot status={state} />
                </span>
                <span {...cn("power")}>
                  {running ? (
                    <Square size={13} strokeWidth={2.25} />
                  ) : (
                    <Play size={14} strokeWidth={2} />
                  )}
                </span>
              </button>

              {/* Double-click: open. On the body and not on the whole block —
                  the left strip is already start/stop, and two clicks on it
                  would start then stop the service. */}
              <div {...cn("body")} onDoubleClick={() => void openService(s)}>
                {/* No “starting…” next to the name: the dot already says it, and
                    saying the same thing twice doesn't make it one. */}
                <span {...cn("name")}>{s.name}</span>

                {/* What prevents starting, said where you clicked. In yellow:
                    it's “your turn”, not a failure — something is waiting for a
                    decision, nothing is broken. */}
                {stuck && (
                  <span {...cn("blocked")}>
                    {stuck.outcome === "alreadyRunning"
                      ? t("services.alreadyRunning")
                      : stuck.outcome === "blocked"
                        ? t("services.blocked", { name: stuck.byName, lock: stuck.lock })
                        : ""}
                  </span>
                )}

                {/* A finished task carries its result: that's all it had to
                    produce. */}
                {task && !running && st?.lastExit != null && (
                  <span {...cn("verdict", { bad: st.lastExit !== 0 })}>
                    {st.lastExit === 0
                      ? t("services.passed")
                      : t("services.failed", { code: st.lastExit })}
                  </span>
                )}

                {/* The port observed in the output is worth the declared one. */}
                {(s.dir || port || s.locks.length > 0) && (
                  <span {...cn("meta")}>
                    {s.dir && (
                      <span {...cn(":pill")}>
                        {s.dir.replace(/[\\/]+$/, "")}/
                      </span>
                    )}
                    {/* Locks are visible: they're what explains why two things
                        don't start together. Without them, serialising looks
                        like a failure. */}
                    {s.locks.map((l) => (
                      <span
                        key={l}
                        {...cn(":pill")}
                        title={t("services.lockHint")}
                      >
                        ⛓ {l}
                      </span>
                    ))}
                    {port && (
                      <span
                        {...cn(":pill", ":port")}
                        title={
                          t(s.port ? "services.portDeclared" : "services.portSeen")
                        }
                      >
                        :{port}
                      </span>
                    )}
                  </span>
                )}

                {/* We detect, we propose, you trigger. */}
                {installs[s.id] && (
                  <InstallBand
                    plan={installs[s.id]!}
                    running={status[installs[s.id]!.id]?.running ?? false}
                    onRun={() => void start(installs[s.id]!)}
                  />
                )}

                {logsOf === s.id && (
                  <>
                    <pre
                      {...cn("logs")}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      {logs.length ? logs.join("\n") : t("services.noOutput")}
                    </pre>
                    {logs.length > 0 && (
                      <button
                        {...cn(":btn", ":sm", ":ghost", "askLogs")}
                        onClick={() => setAsking(s)}
                      >
                        <MessageCircleQuestion size={13} strokeWidth={1.75} />
                        {t("services.askOutput")}
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* Third column. On the title's line these buttons imposed their
                  height on the text; beside it, they cost nothing any more. */}
              <div {...cn("actions")}>
                {/* The log was reachable by clicking the name — so invisible. A
                    feature nothing announces doesn't exist. */}
                <button
                  {...cn(":icon", logsOf === s.id ? "active" : undefined)}
                  title={t("services.viewOutput")}
                  onClick={() => void openLogs(s.id)}
                >
                  <ScrollText size={13} strokeWidth={1.75} />
                </button>
                {port && running && (
                  <button
                    {...cn(":icon")}
                    title={
                      starting
                        ? t("services.notAnswered")
                        : t("services.open", { port })
                    }
                    disabled={starting}
                    onClick={() =>
                      void invoke("open_preview", {
                        url: `http://localhost:${port}`,
                        title: s.name,
                        projectId,
                      })
                    }
                  >
                    <Globe size={13} strokeWidth={1.75} />
                  </button>
                )}
                {running && (
                  <button
                    {...cn(":icon")}
                    title={t("services.restart")}
                    onClick={async () => {
                      await stop(s.id);
                      await start(s);
                    }}
                  >
                    <RotateCw size={13} strokeWidth={1.75} />
                  </button>
                )}
              </div>
            </div>
            </ContextMenu>
          );
  };

  return (
    // No more “Services” block holding rows: **a service is a block**. You read
    // distinct objects first, not a list inside a frame.
    <div {...cn("Services")}>
      {services.length === 0 && !proposals && (
        <div {...cn("empty")}>
          <p>{t("services.none")}</p>
          <button {...cn(":btn", ":sm")} onClick={analyze} disabled={analyzing}>
            <ScanSearch size={13} strokeWidth={1.75} />
            {t(analyzing ? "services.scanning" : "services.scan")}
          </button>
        </div>
      )}

      {/* A title, not a frame. The “Services” block that held rows had gone
          for a good reason — a service is a block, you read distinct objects
          and not a list in a box. What was missing wasn't the frame, it was
          **the column's name and somewhere to put its action**: without it,
          rescanning only existed in the empty state, so not at all as soon as
          one service was declared. */}
      {services.length > 0 && (
        <div {...cn("head", { folded: !open })}>
          {/* The name is the handle; the buttons keep their own, or folding
              would become a click trap. */}
          <button {...cn("foldName")} onClick={toggleFold}>
            <ChevronRight
              size={11}
              strokeWidth={2.25}
              {...cn(":chevron", { open })}
            />
            {t("services.title")}
          </button>
          <button
            {...cn(":icon", "tool")}
            title={t("services.declare")}
            aria-label={t("services.declare")}
            onClick={() =>
              setEditing({
                id: "",
                name: "",
                dir: "",
                command: "",
                port: null,
                description: "",
                kind: "service",
                locks: [],
              })
            }
          >
            <Plus size={13} strokeWidth={2} />
          </button>
          <button
            {...cn(":icon", "tool")}
            title={t("services.rescan")}
            aria-label={t("services.rescan")}
            disabled={analyzing}
            onClick={() => void analyze()}
          >
            <RotateCw size={12} strokeWidth={1.75} {...cn("spin", { analyzing })} />
          </button>
        </div>
      )}

      {error && (
        <div {...cn("error")}>
          <TriangleAlert size={13} strokeWidth={1.75} />
          <span>{error}</span>
        </div>
      )}

      {/* The result doesn't impose itself: it waits, in yellow, for you to
          open it. */}
      {proposals && !modalOpen && (
        <button {...cn("pending")} onClick={() => setModalOpen(true)}>
          <Inbox size={13} strokeWidth={1.75} />
          {proposals.length > 0
            ? t("services.toSort", { count: proposals.length })
            : t("services.scanDone")}
        </button>
      )}

      {asking && (
        <Modal
          title={`Sortie de ${asking.name}`}
          subtitle={t("services.askOutput")}
          onClose={() => setAsking(null)}
        >
          <pre {...cn("logs", "logsBig")}>{logs.join("\n")}</pre>
          <AskPanel
            projectId={projectId}
            what={`sortie du service ${asking.name}`}
            context={logs.slice(-200).join("\n")}
            placeholder={t("git.whyHint")}
          />
        </Modal>
      )}

      {proposals && modalOpen && (
        <Modal
          title={t("services.detected")}
          subtitle={t("services.detectedHint")}
          onClose={() => setModalOpen(false)}
        >
          <Proposals
            items={proposals}
            foundNothing={foundNothing}
            onCancel={() => {
              setModalOpen(false);
              setProposals(null);
            }}
            onAccept={async (accepted) => {
              setModalOpen(false);
              setProposals(null);
              await persist([...services, ...accepted]);
            }}
          />
        </Modal>
      )}

      {/* The three natures, always in the same place and always with their
          count: you choose what you look at without ever losing sight of what
          you aren't looking at. */}
      {open && services.length > 0 && (
        <div {...cn("tabs")}>
          {TABS.map(([k, label]) => {
            const n = of(k).length;
            return (
              <button
                key={k}
                {...cn("tab", { on: shown === k })}
                disabled={n === 0}
                onClick={() => choose(k)}
              >
                {t(label)}
              </button>
            );
          })}
        </div>
      )}

      {open && of(shown).map(card)}

      {/* The form only opens on a gesture, and only writes on save: the
          analysis proposes, the human promotes — correcting is part of
          promoting. */}
      {envDir !== null && (
        <EnvEdit
          projectId={projectId}
          dir={envDir}
          // What runs from this folder will see nothing until it is restarted.
          // We're the only ones who know.
          restartable={services
            .filter((x) => (x.dir ?? "") === envDir && status[x.id]?.running)
            .map((x) => ({ id: x.id, name: x.name }))}
          onRestart={async (id) => {
            const svc = services.find((x) => x.id === id);
            if (!svc) return;
            await stop(id);
            await start(svc);
          }}
          onClose={() => setEnvDir(null)}
        />
      )}

      {editing && (
        <ServiceEdit
          service={editing}
          taken={services.map((x) => x.id)}
          onSave={upsert}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/**
 * Missing dependencies.
 *
 * Preparing the environment is the workshop's job, not the agent's — but it
 * touches the network and the disk, so never on its own.
 */
function InstallBand({
  plan,
  running,
  onRun,
}: {
  plan: Service;
  running: boolean;
  onRun: () => void;
}) {
  const t = useT();
  return (
    <div {...cn("install")}>
      <PackageOpen size={13} strokeWidth={1.75} />
      <span>
        {t(running ? "services.installing" : "services.missingDeps")}
        <span {...cn(":pill")}>{plan.command}</span>
      </span>
      {!running && (
        <button {...cn(":btn", ":sm")} onClick={onRun}>
          {t("services.install")}
        </button>
      )}
    </div>
  );
}

/** The machine proposes, the human promotes. */
function Proposals({
  items,
  foundNothing,
  onAccept,
  onCancel,
}: {
  items: Service[];
  foundNothing: boolean;
  onAccept: (accepted: Service[]) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(items.map((s) => s.id))
  );

  if (items.length === 0) {
    return (
      <div {...cn("proposals")}>
        <p {...cn("proposalDesc")}>
          {foundNothing
            ? t("services.foundNothing")
            : t("services.allDeclared")}
        </p>
        <div {...cn("proposalsActions")}>
          <button {...cn(":btn", ":sm", ":ghost")} onClick={onCancel}>
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <div {...cn("proposals")}>
      {items.map((s) => (
        <label key={s.id} {...cn("proposal")}>
          <input
            type="checkbox"
            checked={picked.has(s.id)}
            onChange={(e) =>
              setPicked((prev) => {
                const next = new Set(prev);
                if (e.target.checked) next.add(s.id);
                else next.delete(s.id);
                return next;
              })
            }
          />
          <span {...cn("proposalBody")}>
            <span {...cn("proposalName")}>{s.name}</span>
            <span {...cn("proposalCmd")}>
              {s.dir ? `${s.dir}/ · ` : ""}
              {s.command}
              {s.port ? ` · :${s.port}` : ""}
            </span>
            {s.description && (
              <span {...cn("proposalDesc")}>{s.description}</span>
            )}
          </span>
        </label>
      ))}

      <div {...cn("proposalsActions")}>
        <button
          {...cn(":btn", ":sm", ":primary")}
          disabled={picked.size === 0}
          onClick={() => onAccept(items.filter((s) => picked.has(s.id)))}
        >
          <Check size={13} strokeWidth={2} />
          {t("services.add")}
        </button>
        <button {...cn(":btn", ":sm", ":ghost")} onClick={onCancel}>
          {t("common.dismiss")}
        </button>
      </div>
    </div>
  );
}
