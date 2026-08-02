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
   * `service` tourne jusqu'à ce qu'on l'arrête et réussit quand son port
   * répond. Les deux autres finissent, et réussissent avec un code de sortie
   * nul — mais un `build` **laisse quelque chose derrière lui** qu'on utilise
   * ensuite, là où un `check` ne laisse qu'une réponse.
   */
  kind: "service" | "build" | "check";
  /** Ressources exclusives : deux choses qui en partagent une se sérialisent. */
  locks: string[];
}

/**
 * Ce qu'un départ a donné. **Un refus n'est pas une erreur** : « ça tourne
 * déjà » et « la ressource est prise » sont des états qu'on montre, pas des
 * pannes qu'on jette dans un bandeau rouge.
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

  /**
   * Ce qui empêche un départ, par identifiant. Ça vit à côté du service
   * concerné et non dans le bandeau d'erreur : « le build tient `target` »
   * n'est pas une panne, c'est une file d'attente d'une place — et ça doit se
   * lire là où on vient de cliquer.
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

  const [open, toggleFold] = useFold(`services:${projectId}`);

  const of = (k: Service["kind"]) => services.filter((s) => s.kind === k);

  /**
   * On ne regarde qu'une nature à la fois.
   *
   * Empilées, les trois se noyaient : on ouvre ses serveurs vingt fois par
   * jour, ses builds de temps en temps, et ses vérifications presque jamais —
   * ce sont les agents qui les lancent. Une bande de trois boutons met la plus
   * fréquente sous la main et laisse les autres **à un clic**, au même endroit,
   * toujours.
   *
   * **Filtrer n'est pas cacher.** La charte interdit de raccourcir une liste à
   * la place de l'humain (§4) ; ce qui est interdit, c'est de retirer l'accès.
   * Ici les trois natures sont visibles en permanence et c'est l'humain qui
   * choisit ce qu'il regarde. Le choix se retient par projet : on rouvre là où
   * on s'était arrêté (§7).
   *
   * Pas de compteur sur les boutons : un nombre qui ne change presque jamais
   * n'apprend rien et se relit à chaque coup d'œil. Une nature vide se voit
   * déjà — son bouton est éteint.
   */
  const TABS = [
    ["service", "Dev"],
    ["build", "Build"],
    ["check", "Check"],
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

  // Le choix retenu peut désigner une nature qui n'existe plus — un build
  // supprimé, un projet qui n'a jamais eu de vérifications. On retombe sur les
  // serveurs plutôt que d'afficher une colonne vide sans raison visible.
  const shown = of(tab).length > 0 || services.length === 0 ? tab : "service";

  /** Ce qu'on peut faire d'un service, réuni au même endroit. */
  const [editing, setEditing] = useState<Service | null>(null);
  /**
   * Le dossier dont on édite les variables — pas le service.
   *
   * Trois services peuvent partager un `dir`, donc un seul `.env` : les
   * rattacher à leur appelant ouvrirait le même fichier depuis trois entrées,
   * et permettrait deux éditions concurrentes du même contenu.
   */
  const [envDir, setEnvDir] = useState<string | null>(null);

  const upsert = (s: Service) =>
    void persist(
      services.some((x) => x.id === s.id)
        ? services.map((x) => (x.id === s.id ? s : x))
        : [...services, s]
    );

  /**
   * Supprimer arrête d'abord.
   *
   * Retirer la définition d'une chose qui tourne laisserait un processus vivant
   * que plus rien ne nomme : ni l'interface ni le superviseur ne sauraient plus
   * l'arrêter, et il squatterait son port jusqu'à la fermeture de
   * l'application. C'est le genre d'orphelin qu'on a déjà payé trois fois.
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
            label: task ? "Stop" : "Stop",
            icon: <Square size={13} strokeWidth={2} />,
            onSelect: () => void stop(s.id),
          }
        : {
            label: task ? "Run" : "Start",
            icon: <Play size={13} strokeWidth={2} />,
            onSelect: () => void start(s),
          },
    ];

    // Relancer n'existait que pour l'agent, par MCP. Un service qu'on vient de
    // reconfigurer se relance pourtant tout le temps.
    if (running && !task) {
      items.push({
        label: "Restart",
        icon: <RotateCw size={13} strokeWidth={1.75} />,
        onSelect: async () => {
          await stop(s.id);
          await start(s);
        },
      });
    }

    items.push({
      label: logsOf === s.id ? "Hide output" : "View output",
      icon: <ScrollText size={13} strokeWidth={1.75} />,
      onSelect: () => void openLogs(s.id),
    });

    if (port && running) {
      items.push({
        label: `Open localhost:${port}`,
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
      label: "Environment",
      icon: <FileKey size={13} strokeWidth={1.75} />,
      onSelect: () => setEnvDir(s.dir ?? ""),
    });
    items.push({
      // Ce qu'on ne saura jamais faire à sa place : la coller dans un terminal.
      label: "Copy command",
      icon: <Copy size={13} strokeWidth={1.75} />,
      onSelect: () => void navigator.clipboard.writeText(s.command),
    });
    items.push({
      // Une variante — `cargo build --release` à côté de `cargo build` — se
      // déclare vite quand on n'a pas à ressaisir nature, dossier et verrous.
      label: "Duplicate",
      icon: <CopyPlus size={13} strokeWidth={1.75} />,
      onSelect: () => setEditing({ ...s, id: "", name: `${s.name} (copie)` }),
    });
    items.push({
      label: "Edit",
      icon: <Pencil size={13} strokeWidth={1.75} />,
      onSelect: () => setEditing(s),
    });

    items.push("separator");
    items.push({
      label: "Delete",
      icon: <Trash2 size={13} strokeWidth={1.75} />,
      danger: true,
      onSelect: () => void remove(s),
    });

    return items;
  };

  /**
   * Le bloc d'un service. Extrait de la boucle parce qu'il y a désormais
   * trois listes à rendre — les redire trois fois les ferait diverger au
   * premier changement.
   */
  const card = (s: Service) => {
          const st = status[s.id];
          const running = st?.running ?? false;
          // Seule question que la mécanique pose : est-ce que ça finit ?
          const task = s.kind !== "service";
          // Vivant ≠ prêt : un processus lancé ne sert à rien tant que son port
          // ne répond pas. Une tâche, elle, n'a pas de « prêt » — elle court
          // puis elle finit.
          const starting = !task && running && st?.ready === false;
          // **Une tâche finie n'est pas un service arrêté.** Son code de sortie
          // est son résultat : 0 se lit comme une réussite, pas comme un repos.
          // `lastExit` peut valoir 0, qui est faux en JS — d'où les tests
          // explicites plutôt qu'un raccourci de véracité.
          const state: Status = running
            ? task || starting
              ? "wait"
              : "on"
            : task && st?.lastExit === 0
              ? "on"
              : st?.lastExit != null && st.lastExit !== 0
                ? "err"
                : "off";
          // Le port observé est un fait, le déclaré n'est qu'une intention :
          // même ordre qu'au sondage, sinon on affiche une adresse fausse.
          const port = task ? null : (st?.detectedPort ?? s.port ?? null);
          const stuck = blocked[s.id];

          return (
            <ContextMenu key={s.id} options={menuFor(s, running, port)}>
            <div {...cn("service", { live: running })}>
              {/* L'état quitte le voisinage du titre pour la marge : il
                  qualifie le bloc entier, pas son nom.
                  Et l'action occupe exactement la place de l'état : au repos on
                  lit ce que c'est, au survol on peut le changer. Un seul
                  endroit à regarder, un seul endroit où cliquer. */}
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

              {/* Double-clic : ouvrir. Sur le corps et pas sur le bloc entier —
                  la bande de gauche est déjà le lancer/arrêter, et deux clics
                  dessus feraient partir puis arrêter le service. */}
              <div {...cn("body")} onDoubleClick={() => void openService(s)}>
                {/* Pas de « démarrage… » à côté du nom : la pastille le dit
                    déjà, et deux fois la même information n'en fait pas une. */}
                <span {...cn("name")}>{s.name}</span>

                {/* Ce qui empêche de partir, dit là où on a cliqué. En jaune :
                    c'est « ton tour », pas une panne — quelque chose attend une
                    décision, il n'y a rien de cassé. */}
                {stuck && (
                  <span {...cn("blocked")}>
                    {stuck.outcome === "alreadyRunning"
                      ? "Already running."
                      : stuck.outcome === "blocked"
                        ? `Waiting: “${stuck.byName}” holds ${stuck.lock}.`
                        : ""}
                  </span>
                )}

                {/* Une tâche finie porte son résultat : c'est tout ce qu'elle
                    avait à produire. */}
                {task && !running && st?.lastExit != null && (
                  <span {...cn("verdict", { bad: st.lastExit !== 0 })}>
                    {st.lastExit === 0
                      ? "Passed"
                      : `Failed · code ${st.lastExit}`}
                  </span>
                )}

                {/* Le port observé dans la sortie vaut le declared port. */}
                {(s.dir || port || s.locks.length > 0) && (
                  <span {...cn("meta")}>
                    {s.dir && (
                      <span {...cn(":pill")}>
                        {s.dir.replace(/[\\/]+$/, "")}/
                      </span>
                    )}
                    {/* Les verrous se voient : c'est ce qui explique pourquoi
                        deux choses ne partent pas ensemble. Sans ça, la
                        sérialisation ressemble à une panne. */}
                    {s.locks.map((l) => (
                      <span
                        key={l}
                        {...cn(":pill")}
                        title="Exclusive resource: nothing else holding it runs at the same time"
                      >
                        ⛓ {l}
                      </span>
                    ))}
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
            </ContextMenu>
          );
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

      {/* Un titre, pas un cadre. Le bloc « Services » qui contenait des lignes
          avait disparu pour une bonne raison — un service est un bloc, on lit
          des objets distincts et non une liste dans une boîte. Ce qui manquait
          n'était pas le cadre, c'était **le nom de la colonne et l'endroit où
          poser son action** : sans lui, re-scanner n'existait que dans l'état
          vide, donc plus du tout dès qu'un service était déclaré. */}
      {services.length > 0 && (
        <div {...cn("head", { folded: !open })}>
          {/* Le nom est la poignée ; les boutons gardent la leur, sinon
              replier deviendrait un piège à clic. */}
          <button {...cn("foldName")} onClick={toggleFold}>
            <ChevronRight
              size={11}
              strokeWidth={2.25}
              {...cn(":chevron", { open })}
            />
            Services
          </button>
          <button
            {...cn(":icon", "tool")}
            title="Declare by hand"
            aria-label="Declare by hand"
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
            title="Rescan the project"
            aria-label="Rescan the project"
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

      {/* Les trois natures, toujours au même endroit et toujours avec leur
          compte : on choisit ce qu'on regarde sans jamais perdre de vue ce
          qu'on ne regarde pas. */}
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
                {label}
              </button>
            );
          })}
        </div>
      )}

      {open && of(shown).map(card)}

      {/* Le formulaire ne s'ouvre que sur un geste, et n'écrit qu'à
          l'enregistrement : l'analyse propose, l'humain promeut — corriger fait
          partie de promouvoir. */}
      {envDir !== null && (
        <EnvEdit
          projectId={projectId}
          dir={envDir}
          // Ce qui tourne depuis ce dossier ne verra rien tant qu'on ne
          // relance pas. On est le seul à le savoir.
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
