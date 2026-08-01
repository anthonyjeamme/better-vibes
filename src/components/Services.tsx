import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  Globe,
  Inbox,
  MessageCircleQuestion,
  PackageOpen,
  Play,
  RotateCw,
  ScanSearch,
  ScrollText,
  Square,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import { subscribe } from "../lib/subscribe";
import AskPanel from "./AskPanel";
import Modal from "./Modal";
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
}

interface StatusRow {
  id: string;
  running: boolean;
  pid: number | null;
  startedAt: number | null;
  lastExit: number | null;
  /** null = indéterminable (aucun port connu), false = démarrage, true = prêt. */
  ready: boolean | null;
  /** Port lu dans la sortie du service, quand il n'était pas déclaré. */
  detectedPort: number | null;
}

/**
 * Autorité unique sur ce qui tourne.
 * La définition des services vit dans `.better-vibes/services.json`, versionnée
 * avec le projet. L'analyse ne fait que **proposer** : rien n'est enregistré
 * tant que l'humain n'a pas promu.
 */
export default function Services({ projectId }: { projectId: string }) {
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

  // `installs` est lu ET écrit par le rafraîchissement. Le mettre en dépendance
  // recréerait la fonction à chaque tour, donc relancerait l'effet qui
  // s'abonne — désabonnement en boucle et écoutes fantômes. Il passe donc par
  // une référence, jamais par une dépendance.
  const installsRef = useRef<Record<string, Service | null>>({});

  const refreshStatus = useCallback(
    async (list: Service[]) => {
      if (list.length === 0) return setStatus({});

      // Les installations en cours sont des services comme les autres : on
      // interroge leur état en même temps.
      const plans = Object.values(installsRef.current).filter(
        Boolean
      ) as Service[];
      const res = await invoke<StatusRow[]>("services_status", {
        projectId,
        services: [...list, ...plans],
      });
      setStatus(Object.fromEntries(res.map((s) => [s.id, s])));

      // Un `node_modules` peut apparaître (installation finie) ou disparaître.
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

  // Un service peut mourir tout seul : on constate plutôt que de supposer.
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
      // On distingue « rien de lançable » de « rien de nouveau » : ce n'est pas
      // le même diagnostic.
      setFoundNothing(found.length === 0);
      setProposals(found.filter((s) => !known.has(s.id)));
    } catch (e) {
      setError(String(e));
    } finally {
      setAnalyzing(false);
    }
  };

  const start = async (s: Service) => {
    setError(null);
    try {
      await invoke("service_start", { projectId, service: s });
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
   * Double-clic : ouvrir le service.
   *
   * On ne classe pas « web / pas web » — on observe, comme pour le port. On
   * lance si besoin, puis on guette un port qui réponde. S'il en apparaît un,
   * on ouvre la page ; sinon le service est simplement lancé, et c'est tout ce
   * qu'il y avait à faire.
   */
  const openService = async (s: Service) => {
    const before = status[s.id];
    const wasRunning = before?.running ?? false;
    const knownPort = s.port ?? before?.detectedPort ?? null;

    if (!wasRunning) await start(s);
    // Déjà lancé et sans port : il n'y a rien à ouvrir.
    if (wasRunning && !knownPort) return;

    const deadline = Date.now() + 20_000;
    for (;;) {
      const [row] = await invoke<StatusRow[]>("services_status", {
        projectId,
        services: [s],
      });
      const port = s.port ?? row?.detectedPort ?? null;
      // Vivant ne suffit pas : on n'ouvre que quand le port répond.
      if (port && row?.ready !== false) {
        const url = `http://localhost:${port}`;
        // Où ouvrir est une préférence, pas une évidence : certains veulent
        // leurs extensions et leurs sessions, d'autres l'aperçu annotable.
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

  return (
    // Plus de bloc « Services » qui contient des lignes : **un service est un
    // bloc**. On lit d'abord des objets distincts, pas une liste dans un cadre.
    <div {...cn("Services")}>
      {services.length === 0 && !proposals && (
        <div {...cn("empty")}>
          <p>Nothing declared for this project.</p>
          <button {...cn(":btn", ":sm")} onClick={analyze} disabled={analyzing}>
            <ScanSearch size={13} strokeWidth={1.75} />
            {analyzing ? "Scanning…" : "Scan the project"}
          </button>
        </div>
      )}

      {analyzing && services.length > 0 && (
        <p {...cn("hint")}>Scanning…</p>
      )}

      {error && (
        <div {...cn("error")}>
          <TriangleAlert size={13} strokeWidth={1.75} />
          <span>{error}</span>
        </div>
      )}

      {/* Le résultat ne s'impose pas : il attend, en jaune, que tu l'ouvres. */}
      {proposals && !modalOpen && (
        <button {...cn("pending")} onClick={() => setModalOpen(true)}>
          <Inbox size={13} strokeWidth={1.75} />
          {proposals.length > 0
            ? `${proposals.length} service${proposals.length > 1 ? "s" : ""} to sort`
            : "Scan finished"}
        </button>
      )}

      {asking && (
        <Modal
          title={`Sortie de ${asking.name}`}
          subtitle="The question goes out with the last lines of the log."
          onClose={() => setAsking(null)}
        >
          <pre {...cn("logs", "logsBig")}>{logs.join("\n")}</pre>
          <AskPanel
            projectId={projectId}
            what={`sortie du service ${asking.name}`}
            context={logs.slice(-200).join("\n")}
            placeholder="Why this error? What's missing?"
          />
        </Modal>
      )}

      {proposals && modalOpen && (
        <Modal
          title="Detected services"
          subtitle="Tick what you keep. Nothing is saved until you confirm."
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

      {services.map((s) => {
          const st = status[s.id];
          const running = st?.running ?? false;
          // Vivant ≠ prêt : un processus lancé ne sert à rien tant que son port
          // ne répond pas.
          const starting = running && st?.ready === false;
          const ready = running && st?.ready !== false;
          const state: Status = starting
            ? "wait"
            : ready
              ? "on"
              : st?.lastExit
                ? "err"
                : "off";
          // Le declared port est une intention, le port observé est un fait.
          // Tout ce qui suit doit marcher avec l'un comme avec l'autre.
          const port = s.port ?? st?.detectedPort ?? null;

          return (
            <div key={s.id} {...cn("service", { live: running })}>
              {/* L'état quitte le voisinage du titre pour la marge : il
                  qualifie le bloc entier, pas son nom.
                  Et l'action occupe exactement la place de l'état : au repos on
                  lit ce que c'est, au survol on peut le changer. Un seul
                  endroit à regarder, un seul endroit où cliquer. */}
              <button
                {...cn("gutter", { on: running })}
                title={running ? "Stop" : "Start"}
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

              {/* Double-clic : ouvrir. Sur le corps et pas sur le bloc entier —
                  la bande de gauche est déjà le lancer/arrêter, et deux clics
                  dessus feraient partir puis arrêter le service. */}
              <div {...cn("body")} onDoubleClick={() => void openService(s)}>
                {/* Pas de « démarrage… » à côté du nom : la pastille le dit
                    déjà, et deux fois la même information n'en fait pas une. */}
                <span {...cn("name")}>{s.name}</span>

                {/* Le port observé dans la sortie vaut le declared port. */}
                {(s.dir || port) && (
                  <span {...cn("meta")}>
                    {s.dir && (
                      <span {...cn(":pill")}>
                        {s.dir.replace(/[\\/]+$/, "")}/
                      </span>
                    )}
                    {port && (
                      <span
                        {...cn(":pill", ":port")}
                        title={
                          s.port ? "declared port" : "port seen at startup"
                        }
                      >
                        :{port}
                      </span>
                    )}
                  </span>
                )}

                {/* On détecte, on propose, tu déclenches. */}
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
                      {logs.length ? logs.join("\n") : "aucune sortie"}
                    </pre>
                    {logs.length > 0 && (
                      <button
                        {...cn(":btn", ":sm", ":ghost", "askLogs")}
                        onClick={() => setAsking(s)}
                      >
                        <MessageCircleQuestion size={13} strokeWidth={1.75} />
                        Ask about this output
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* Troisième colonne. Sur la ligne du titre, ces boutons
                  imposaient leur hauteur au texte ; à côté, ils ne coûtent
                  plus rien. */}
              <div {...cn("actions")}>
                {/* Le log était accessible en cliquant le nom — donc invisible.
                    Une fonctionnalité que rien n'annonce n'existe pas. */}
                <button
                  {...cn(":icon", logsOf === s.id ? "active" : undefined)}
                  title="View output"
                  onClick={() => void openLogs(s.id)}
                >
                  <ScrollText size={13} strokeWidth={1.75} />
                </button>
                {port && running && (
                  <button
                    {...cn(":icon")}
                    title={
                      starting
                        ? "The server hasn't answered yet"
                        : `Ouvrir localhost:${port}`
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
                    title="Restart"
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
          );
        })}
    </div>
  );
}

/**
 * Dépendances manquantes.
 *
 * Préparer l'environnement est le travail du poste, pas de l'agent — mais ça
 * touche au réseau et au disque, donc jamais tout seul.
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
  return (
    <div {...cn("install")}>
      <PackageOpen size={13} strokeWidth={1.75} />
      <span>
        {running ? "installation…" : "missing dependencies"}
        <span {...cn(":pill")}>{plan.command}</span>
      </span>
      {!running && (
        <button {...cn(":btn", ":sm")} onClick={onRun}>
          Install
        </button>
      )}
    </div>
  );
}

/** La machine propose, l'humain promeut. */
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
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(items.map((s) => s.id))
  );

  if (items.length === 0) {
    return (
      <div {...cn("proposals")}>
        <p {...cn("proposalDesc")}>
          {foundNothing
            ? "The agent found no reliable start command in this folder. It is told never to invent one — this may simply be the wrong folder."
            : "Tout ce qui a été trouvé est déjà déclaré."}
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
          Add
        </button>
        <button {...cn(":btn", ":sm", ":ghost")} onClick={onCancel}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
