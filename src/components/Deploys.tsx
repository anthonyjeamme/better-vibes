import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  ChevronRight,
  Eye,
  Plus,
  RefreshCw,
  Rocket,
  ScrollText,
} from "lucide-react";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import { useFold } from "../lib/fold";
import { subscribe } from "../lib/subscribe";
import { stream } from "../store/acpStream";
import Modal from "./Modal";
import StatusDot, { type Status } from "./StatusDot";
import styles from "./Deploys.module.scss";

const cn = getClassName(styles);

/** Miroir de `deploys.rs` — le vocabulaire de la maison, pas celui du
 *  fournisseur. */
export interface Target {
  id: string;
  provider: string;
  name: string;
  project: string;
  team: string;
  /** Les branches suivies. Vide : le dernier, toutes branches confondues. */
  branches: string[];
}

interface Key {
  id: string;
  provider: string;
  /** Le nom donné à l'ajout. */
  label: string;
  /** Le compte qu'elle ouvre, lu chez le fournisseur. */
  account: string;
}

interface Choice {
  project: string;
  name: string;
  team: string;
  teamName: string;
}

interface Deployment {
  id: string;
  target: string;
  state: string;
  env: string;
  branch: string;
  commit: string;
  message: string;
  url: string;
  created: number;
}

interface Fetched {
  list: Deployment[];
  errors: string[];
}

/** Miroir de `deploys::Watch` — un agent attend le verdict de cette branche. */
interface Watch {
  target: string;
  branch: string;
  /** Vide tant que le guet court. */
  outcome: string;
}

/** Le vocabulaire du point : un build qui tourne **attend**, comme un service
 *  qui démarre — même pastille, même promesse. */
function dotOf(state: string): Status {
  switch (state) {
    case "ready":
      return "on";
    case "queued":
    case "building":
      return "wait";
    case "error":
      return "err";
    default:
      return "off";
  }
}

/** « il y a 3 h », plutôt qu'une date à décoder. Même règle que la liste des
 *  sessions. */
function ago(ms: number) {
  if (!ms) return "";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return translate("time.justNow");
  if (min < 60) return translate("time.minutes", { n: min });
  const h = Math.round(min / 60);
  if (h < 24) return translate("time.hours", { n: h });
  const d = Math.round(h / 24);
  return d === 1 ? translate("time.yesterday") : translate("time.days", { n: d });
}

/**
 * Le prompt du journal en échec. En dur et en français, comme les autres
 * consignes de la maison (`fixPrompt`, `DECOMPOSE_PROMPT`) : c'est une
 * instruction à l'agent, pas un texte d'interface.
 */
const logPrompt = (name: string, d: Deployment, log: string) =>
  `Le déploiement « ${name} »${d.branch ? ` (branche ${d.branch}` : ""}${
    d.commit ? `${d.branch ? ", " : " ("}commit ${d.commit.slice(0, 7)}` : ""
  }${d.branch || d.commit ? ")" : ""} a échoué. Voici le journal du build :

${log}

Trouve la cause de l'échec. Si elle est dans le dépôt, corrige-la ; si elle est ailleurs (variable d'environnement, configuration chez le fournisseur), dis-le clairement plutôt que de modifier du code.`;

/** Ce qu'une clé du poste donne à voir, une fois lu. */
interface Seen {
  key: Key;
  choices: Choice[];
}

/** Ce que la modale rend : un projet voulu, et ses branches. */
export interface Wanted {
  choice: Choice;
  branches: string[];
}

/**
 * La modale du choix : on coche des projets, puis la ou les branches de
 * chacun, et « Terminé » arbitre.
 *
 * Les clés viennent des réglages du projet — ici on ne colle rien, on
 * **choisit** dans ce qu'elles donnent à voir. Les branches proposées sont
 * celles des derniers déploiements : une branche jamais déployée n'a pas de
 * « dernier » à suivre.
 */
function Picker({
  projectId,
  followed,
  onDone,
  onClose,
}: {
  projectId: string;
  followed: Target[];
  /** Les projets voulus et leurs branches. À l'appelant d'arbitrer. */
  onDone: (wanted: Wanted[], shown: Set<string>) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [seen, setSeen] = useState<Seen[] | null>(null);
  const [noKeys, setNoKeys] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [sel, setSel] = useState<Set<string>>(
    () => new Set(followed.map((x) => x.project))
  );
  /** Les branches cochées, par projet. Prend le suivi actuel au départ. */
  const [picked, setPicked] = useState<Record<string, Set<string>>>(() =>
    Object.fromEntries(followed.map((x) => [x.project, new Set(x.branches)]))
  );
  /** Les branches que le projet a montrées. `null` = en cours de lecture. */
  const [opts, setOpts] = useState<Record<string, string[] | null>>({});
  const [filter, setFilter] = useState("");

  useEffect(() => {
    let alive = true;
    void (async () => {
      const keys = await invoke<Key[]>("deploy_keys_list", { projectId }).catch(() => []);
      if (!alive) return;
      if (keys.length === 0) {
        setNoKeys(true);
        setSeen([]);
        return;
      }
      // Toutes les clés en même temps : la liste est une seule question —
      // « qu'est-ce qu'on peut suivre ? » — pas une par compte.
      const read = await Promise.all(
        keys.map(async (key) => {
          try {
            return {
              key,
              choices: await invoke<Choice[]>("deploy_projects", {
                projectId,
                keyId: key.id,
              }),
            };
          } catch (e) {
            if (alive) setErrors((prev) => [...prev, `${key.label} : ${String(e)}`]);
            return { key, choices: [] };
          }
        })
      );
      if (alive) setSeen(read);
    })();
    return () => {
      alive = false;
    };
  }, [projectId]);

  /** Les projets dont les branches ont déjà été demandées. Une ref et pas
   *  l'état `opts` : la garde doit tenir au moment de l'appel, pas au dernier
   *  rendu — lue depuis un effet, la version d'état était périmée et chaque
   *  coche relançait toutes les lectures. */
  const asked = useRef<Set<string>>(new Set());

  /** Les branches d'un projet coché, lues une seule fois. */
  const loadBranches = useCallback((keyId: string, c: Choice) => {
    if (asked.current.has(c.project)) return;
    asked.current.add(c.project);
    setOpts((prev) => ({ ...prev, [c.project]: null }));
    void invoke<string[]>("deploy_branches", {
      projectId,
      keyId,
      project: c.project,
      team: c.team,
    })
      .then((list) => setOpts((prev) => ({ ...prev, [c.project]: list })))
      .catch((e) => {
        setOpts((prev) => ({ ...prev, [c.project]: [] }));
        setErrors((prev) => [...prev, `${c.name} : ${String(e)}`]);
      });
  }, [projectId]);

  /**
   * Chaque projet une seule fois, au premier compte qui le montre : deux clés
   * voient souvent la même équipe, et un identifiant coché deux fois se
   * cocherait partout.
   */
  const taken = new Set<string>();
  const accounts = (seen ?? []).map(({ key, choices }) => ({
    key,
    choices: choices.filter(
      (c) => !taken.has(c.project) && (taken.add(c.project), true)
    ),
  }));

  // Les projets déjà suivis montrent leurs branches dès l'ouverture : c'est
  // eux qu'on vient le plus souvent retoucher. La garde est dans
  // `loadBranches` — l'effet peut repasser sans coût.
  useEffect(() => {
    if (!seen) return;
    for (const { key, choices } of seen) {
      for (const c of choices) {
        if (sel.has(c.project)) loadBranches(key.id, c);
      }
    }
  }, [seen, sel, loadBranches]);

  const all = accounts.flatMap((s) => s.choices);
  const shown = new Set(all.map((c) => c.project));
  const match = (c: Choice) =>
    `${c.teamName} ${c.name}`.toLowerCase().includes(filter.trim().toLowerCase());

  const toggleProject = (keyId: string, c: Choice) =>
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(c.project)) {
        next.delete(c.project);
      } else {
        next.add(c.project);
        loadBranches(keyId, c);
      }
      return next;
    });

  const toggleBranch = (project: string, branch: string) =>
    setPicked((prev) => {
      const mine = new Set(prev[project] ?? []);
      if (mine.has(branch)) mine.delete(branch);
      else mine.add(branch);
      return { ...prev, [project]: mine };
    });

  /** Cochées d'abord — une branche suivie mais sortie des dernières lectures
   *  reste visible, sinon on ne pourrait plus la décocher. */
  const branchesOf = (project: string): string[] => {
    const known = opts[project] ?? [];
    const mine = [...(picked[project] ?? [])].filter((b) => !known.includes(b));
    return [...mine, ...known];
  };

  return (
    <Modal title={t("deploys.pickTitle")} subtitle={t("deploys.pickHint")} onClose={onClose}>
      <div {...cn("pick")}>
        {errors.map((e) => (
          <p key={e} {...cn("error")}>
            {e}
          </p>
        ))}

        {seen === null && <p {...cn("empty")}>{t("deploys.reading")}</p>}
        {noKeys && <p {...cn("empty")}>{t("deploys.noKeys")}</p>}

        {/* Toujours là dès que la liste l'est : un filtre qui apparaît selon
            le nombre d'entrées est un filtre qu'on cherche. */}
        {seen !== null && !noKeys && (
          <input
            value={filter}
            placeholder={t("deploys.filter")}
            onChange={(e) => setFilter(e.target.value)}
          />
        )}

        {accounts.map(({ key, choices }) => (
          <div key={key.id} {...cn("account")}>
            {/* La clé ne se nomme qu'à plusieurs : seule, elle ne distingue
                rien. Le compte suit le nom quand il en dit autre chose — deux
                clés du même compte sont le cas courant, et alors seul le nom
                les sépare. */}
            {accounts.length > 1 && (
              <div {...cn("accountName")}>
                {key.label}
                {key.account && key.account !== key.label && (
                  <span {...cn("accountWho")}>{key.account}</span>
                )}
              </div>
            )}
            {choices.filter(match).map((c) => (
              <div key={c.project}>
                <button
                  {...cn("choice", { on: sel.has(c.project) })}
                  onClick={() => toggleProject(key.id, c)}
                >
                  <span {...cn("box")}>
                    {sel.has(c.project) && <Check size={11} strokeWidth={2.5} />}
                  </span>
                  <span {...cn("what")}>{c.name}</span>
                  {c.teamName && <span {...cn("teamName")}>{c.teamName}</span>}
                </button>

                {/* Les branches, sous le projet coché. Aucune cochée : le
                    dernier tout court, et la liste le dit. */}
                {sel.has(c.project) && (
                  <div {...cn("branches")}>
                    {opts[c.project] === null && (
                      <p {...cn("empty")}>{t("deploys.reading")}</p>
                    )}
                    {branchesOf(c.project).map((b) => (
                      <button
                        key={b}
                        {...cn("choice", "branchRow", {
                          on: picked[c.project]?.has(b) ?? false,
                        })}
                        onClick={() => toggleBranch(c.project, b)}
                      >
                        <span {...cn("box")}>
                          {(picked[c.project]?.has(b) ?? false) && (
                            <Check size={11} strokeWidth={2.5} />
                          )}
                        </span>
                        <span {...cn("what")}>{b}</span>
                      </button>
                    ))}
                    {(picked[c.project]?.size ?? 0) === 0 &&
                      opts[c.project] !== null && (
                        <p {...cn("empty")}>{t("deploys.anyBranch")}</p>
                      )}
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}

        <div {...cn("pickRow")}>
          <button {...cn(":btn", ":sm", ":ghost")} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            {...cn(":btn", ":sm", ":primary")}
            disabled={seen === null}
            onClick={() =>
              onDone(
                all
                  .filter((c) => sel.has(c.project))
                  .map((c) => ({
                    choice: c,
                    branches: [...(picked[c.project] ?? [])],
                  })),
                shown
              )
            }
          >
            {t("common.done")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Ce qui se livre, à côté de ce qui s'exécute.
 *
 * **Pas un service** : un déploiement est un état distant en lecture seule —
 * le geste de livraison reste `git push`, ce panneau regarde ce qu'il en
 * advient. D'où trois rythmes et pas un polling : à l'arrivée, quand git a
 * bougé (`refreshKey` — un push vient peut-être de partir), et toutes les
 * vingt secondes **seulement** tant qu'un build tourne. Au repos, il dort.
 *
 * Plusieurs projets, une ou plusieurs branches par projet, et **une seule
 * ligne par branche : le dernier déploiement**. La question du panneau est
 * « où en est main ? », jamais « que s'est-il passé ? » — l'historique, le
 * tableau de bord du fournisseur l'a déjà.
 */
export default function Deploys({
  projectId,
  refreshKey,
}: {
  projectId: string;
  refreshKey: number;
}) {
  const t = useT();
  const [open, toggle] = useFold(`deploys:${projectId}`);
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [rows, setRows] = useState<Deployment[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [sendingLog, setSendingLog] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  // Lue ET écrite par le rafraîchissement : en dépendance elle relancerait
  // l'effet à chaque lecture. Même choix que `installs` dans les services.
  const targetsRef = useRef<Target[]>([]);

  useEffect(() => {
    let alive = true;
    setTargets(null);
    setRows([]);
    invoke<Target[]>("deploys_read", { projectId })
      .then((list) => {
        if (!alive) return;
        targetsRef.current = list;
        setTargets(list);
      })
      .catch(() => alive && setTargets([]));
    return () => {
      alive = false;
    };
  }, [projectId]);

  const refresh = useCallback(async () => {
    if (targetsRef.current.length === 0) return;
    setFetching(true);
    try {
      const got = await invoke<Fetched>("deploys_fetch", { projectId });
      setRows(got.list);
      setErrors(got.errors);
    } catch (e) {
      setErrors([String(e)]);
    } finally {
      setFetching(false);
    }
  }, [projectId]);

  // À l'arrivée des cibles, et quand git a bougé : un push vient peut-être de
  // partir, c'est le moment où l'on attend un build.
  useEffect(() => {
    if (targets && targets.length > 0) void refresh();
  }, [targets, refreshKey, refresh]);

  // Tant qu'un build tourne, on repasse — et seulement tant qu'il tourne.
  const active = rows.some((d) => d.state === "queued" || d.state === "building");
  useEffect(() => {
    if (!active) return;
    const id = window.setTimeout(() => void refresh(), 20_000);
    return () => window.clearTimeout(id);
  }, [active, rows, refresh]);

  /**
   * Les branches qu'un agent surveille.
   *
   * **On ne sonde pas d'ici** : le guetteur vit côté Rust, il tient déjà son
   * horloge, et une seconde ici doublerait les appels au fournisseur pour la
   * même question. On lit son registre à l'arrivée, puis à chaque fois qu'il
   * bouge.
   *
   * Un verdict rendu vaut aussi relecture de la liste : s'il est tombé, c'est
   * qu'un déploiement a bougé, et le panneau montrerait encore l'état d'avant.
   */
  const [watched, setWatched] = useState<Watch[]>([]);
  const readWatched = useCallback(
    () =>
      invoke<Watch[]>("deploys_watching", { projectId })
        .then(setWatched)
        .catch(() => setWatched([])),
    [projectId]
  );

  useEffect(() => {
    void readWatched();
  }, [readWatched]);

  useEffect(
    () =>
      subscribe(
        listen<{ projectId: string }>("deploys://watch", (e) => {
          if (e.payload.projectId === projectId) void readWatched();
        })
      ),
    [projectId, readWatched]
  );

  useEffect(
    () =>
      subscribe(
        listen<{ projectId: string }>("deploys://ended", (e) => {
          if (e.payload.projectId !== projectId) return;
          void readWatched();
          void refresh();
        })
      ),
    [projectId, readWatched, refresh]
  );

  /** Un guet **en cours** sur cette branche. Un verdict rendu n'en est plus un. */
  const watching = (target: string, branch: string) =>
    watched.some((w) => !w.outcome && w.target === target && w.branch === branch);

  /**
   * Le verdict de la modale. Une cible qui n'apparaissait pas dans la liste —
   * sa clé a été oubliée depuis — n'est **pas** désuivie en silence : on ne
   * retire que ce qui a été montré puis décoché. Un projet gardé reprend ses
   * branches telles que cochées, identité comprise.
   */
  const applyPick = async (wanted: Wanted[], shown: Set<string>) => {
    setPicking(false);
    const current = targets ?? [];
    const wantedBy = new Map(wanted.map((w) => [w.choice.project, w]));
    const kept = current
      .filter((x) => !shown.has(x.project) || wantedBy.has(x.project))
      .map((x) => {
        const w = wantedBy.get(x.project);
        return w ? { ...x, branches: w.branches } : x;
      });
    const known = new Set(current.map((x) => x.project));
    const added: Target[] = wanted
      .filter((w) => !known.has(w.choice.project))
      .map((w, i) => ({
        id: `${Date.now().toString(36)}-${i}`,
        provider: "vercel",
        name: w.choice.name,
        project: w.choice.project,
        team: w.choice.team,
        branches: w.branches,
      }));
    const saved = await invoke<Target[]>("deploys_write", {
      projectId,
      targets: [...kept, ...added],
    }).catch(() => current);
    targetsRef.current = saved;
    setTargets(saved);
    setRows((r) => r.filter((d) => saved.some((x) => x.id === d.target)));
  };

  /** Un déploiement prêt s'ouvre **dans l'aperçu**, pas dans un navigateur à
   *  côté : c'est là que vivent les annotations et les captures — le harnais
   *  de validation travaille sur le déploiement réel. */
  const look = (d: Deployment) => {
    if (!d.url) return;
    const name = targets?.find((x) => x.id === d.target)?.name ?? "";
    void invoke("open_preview", {
      url: d.url,
      title: [name, d.branch].filter(Boolean).join(" · ") || d.url,
      projectId,
    }).catch((e) => setErrors([String(e)]));
  };

  /** Un build cassé ne se lit pas ici : son journal part dans la conversation
   *  principale, où l'on peut répondre « corrige ». */
  const handLog = async (d: Deployment) => {
    setSendingLog(d.id);
    try {
      const log = await invoke<string>("deploy_log", {
        projectId,
        targetId: d.target,
        deploymentId: d.id,
      });
      const name = targets?.find((x) => x.id === d.target)?.name ?? "";
      await stream.start(projectId);
      await stream.prompt(logPrompt(name, d, log), {
        echoText: `Diagnostiquer l'échec du déploiement « ${name || d.branch || d.id.slice(0, 7)} »`,
      });
    } catch (e) {
      setErrors([String(e)]);
    } finally {
      setSendingLog(null);
    }
  };

  // Rien tant qu'on ne sait pas s'il y a des cibles : un panneau qui
  // apparaît-disparaît au chargement se lit comme un défaut.
  if (targets === null) return null;

  return (
    <div {...cn(":panel", "Deploys")}>
      <button {...cn(":panel-title", ":fold", { ":folded": !open })} onClick={toggle}>
        <ChevronRight size={11} strokeWidth={2.25} {...cn(":chevron", { open })} />
        <Rocket size={12} strokeWidth={1.75} />
        {t("deploys.title")}
        {/* Un build en cours se voit depuis le titre, panneau plié compris :
            c'est précisément l'information qu'on attend après un push. */}
        {active && <StatusDot status="wait" />}
      </button>

      {targets.length > 0 && (
        <button
          {...cn(":icon", "corner")}
          title={t("deploys.refresh")}
          disabled={fetching}
          onClick={() => void refresh()}
        >
          <RefreshCw size={12} strokeWidth={1.75} {...cn({ spin: fetching })} />
        </button>
      )}

      {/* La modale reste hors du pli : replier pendant qu'on choisit ne doit
          pas la faire disparaître sous les doigts. */}
      {picking && (
        <Picker
          projectId={projectId}
          followed={targets}
          onDone={(wanted, shown) => void applyPick(wanted, shown)}
          onClose={() => setPicking(false)}
        />
      )}

      {open && (
        <>
          {errors.map((e) => (
            <p key={e} {...cn("error")}>
              {e}
            </p>
          ))}

          {targets.map((target) => {
            const mine = rows.filter((d) => d.target === target.id);
            return (
              <div key={target.id} {...cn("group")}>
                {/* Le nom du projet n'apparaît qu'à plusieurs : seul, il ne
                    distinguerait rien. */}
                {targets.length > 1 && (
                  <div {...cn("groupName")}>{target.name || target.project}</div>
                )}
                {mine.length === 0 && !fetching && (
                  <p {...cn("empty")}>{t("deploys.empty")}</p>
                )}
                {mine.map((d) => (
                  <div key={d.id} {...cn("line")}>
                    <button
                      {...cn("row")}
                      title={[d.message, d.commit.slice(0, 7), d.url]
                        .filter(Boolean)
                        .join("\n")}
                      onClick={() => look(d)}
                    >
                      <StatusDot status={dotOf(d.state)} />
                      {/* La branche d'abord : c'est la ligne « où en est
                          main ? », le message ne fait que la dater. */}
                      {d.branch && <span {...cn("branch")}>{d.branch}</span>}
                      {/* Un agent attend le verdict de cette branche. C'est
                          l'information qui manquait le plus : sans elle, on ne
                          sait pas si quelqu'un d'autre regarde déjà. */}
                      {watching(target.id, d.branch) && (
                        <span {...cn("watch")} title={t("deploys.watching")}>
                          <Eye size={11} strokeWidth={1.75} />
                        </span>
                      )}
                      <span {...cn("env", { prod: d.env === "production" })}>
                        {t(d.env === "production" ? "deploys.production" : "deploys.preview")}
                      </span>
                      <span {...cn("what")}>
                        {d.message || d.id.slice(0, 7)}
                      </span>
                      <span {...cn("when")}>{ago(d.created)}</span>
                    </button>
                    {d.state === "error" && (
                      <button
                        {...cn(":icon", "log")}
                        title={t("deploys.log")}
                        disabled={sendingLog === d.id}
                        onClick={() => void handLog(d)}
                      >
                        <ScrollText size={12} strokeWidth={1.75} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            );
          })}

          <button
            {...cn(targets.length === 0 ? "link" : "linkMore")}
            onClick={() => setPicking(true)}
          >
            <Plus size={11} strokeWidth={1.75} />
            {t("deploys.add")}
          </button>
        </>
      )}
    </div>
  );
}
