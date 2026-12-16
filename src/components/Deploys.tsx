import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  ChevronRight,
  Eye,
  Pencil,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  ScrollText,
} from "lucide-react";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import { useFold } from "../lib/fold";
import { subscribe } from "../lib/subscribe";
import { stream } from "../store/agentStream";
import Modal from "./Modal";
import StatusDot, { type Status } from "./StatusDot";
import styles from "./Deploys.module.scss";

const cn = getClassName(styles);

/** Miroir de `deploys.rs` — le vocabulaire de la maison, pas celui du
 *  fournisseur.
 *
 *  **Une cible est un flux, un seul** : une branche chez Vercel, un service ×
 *  environnement chez Railway. Suivre deux branches du même projet fait deux
 *  cibles — d'où une ligne par cible dans le panneau, et plus de groupes. */
export interface Target {
  id: string;
  provider: string;
  /** Ce qui se lit, flux compris : « boutique · main ». */
  name: string;
  /** L'équipe ou le workspace. Vide pour un compte personnel. */
  scope: string;
  project: string;
  /** Opaque : seul le fournisseur qui l'a écrit sait le relire. */
  stream: string;
}

interface Key {
  id: string;
  provider: string;
  /** Le nom donné à l'ajout. */
  label: string;
  /** Le compte qu'elle ouvre, lu chez le fournisseur. */
  account: string;
}

/** Un projet chez le fournisseur — le premier des deux niveaux du choix. */
interface Choice {
  provider: string;
  project: string;
  name: string;
  scope: string;
  scopeName: string;
}

/** Ce qu'on peut suivre dans un projet — le second niveau. Une branche, un
 *  service : le mot change, le geste non. */
interface Stream {
  id: string;
  name: string;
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

/** Miroir de `deploys::Watch` — un agent attend le verdict de cette cible. */
interface Watch {
  target: string;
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

/** Ce que la modale rend : un projet voulu, et ses flux. */
export interface Wanted {
  choice: Choice;
  streams: Stream[];
}

/**
 * La modale du choix : on coche des projets, puis ce qu'on suit dans chacun,
 * et « Terminé » arbitre.
 *
 * **Deux niveaux, et c'est tout ce que les fournisseurs ont en commun.** Ce
 * qu'on coche au second dépend de celui qui répond — des branches chez Vercel,
 * des services × environnements chez Railway — et l'écran n'a pas à le savoir :
 * il affiche des noms et rend des identifiants qu'il ne relit jamais.
 *
 * Les clés viennent des préférences et des options du projet — ici on ne colle
 * rien, on **choisit** dans ce qu'elles donnent à voir. Celles réservées à un
 * autre projet n'y figurent pas.
 */
function Picker({
  projectId,
  followed,
  onDone,
  onClose,
}: {
  projectId: string;
  followed: Target[];
  /** Les projets voulus et leurs flux. À l'appelant d'arbitrer. */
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
  /** Les flux cochés, par projet. Prend le suivi actuel au départ — une cible
   *  étant un flux, chaque cible suivie y met le sien. */
  const [picked, setPicked] = useState<Record<string, Set<string>>>(() => {
    const out: Record<string, Set<string>> = {};
    for (const t of followed) (out[t.project] ??= new Set()).add(t.stream);
    return out;
  });
  /** Les flux que le projet a montrés. `null` = en cours de lecture. */
  const [opts, setOpts] = useState<Record<string, Stream[] | null>>({});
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
              choices: await invoke<Choice[]>("deploy_projects", { keyId: key.id }),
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

  /** Les projets dont les flux ont déjà été demandés. Une ref et pas
   *  l'état `opts` : la garde doit tenir au moment de l'appel, pas au dernier
   *  rendu — lue depuis un effet, la version d'état était périmée et chaque
   *  coche relançait toutes les lectures. */
  const asked = useRef<Set<string>>(new Set());

  /** Les flux d'un projet coché, lus une seule fois. */
  const loadStreams = useCallback((keyId: string, c: Choice) => {
    if (asked.current.has(c.project)) return;
    asked.current.add(c.project);
    setOpts((prev) => ({ ...prev, [c.project]: null }));
    void invoke<Stream[]>("deploy_streams", { keyId, choice: c })
      .then((list) => setOpts((prev) => ({ ...prev, [c.project]: list })))
      .catch((e) => {
        setOpts((prev) => ({ ...prev, [c.project]: [] }));
        setErrors((prev) => [...prev, `${c.name} : ${String(e)}`]);
      });
  }, []);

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

  // Les projets déjà suivis montrent leurs flux dès l'ouverture : c'est eux
  // qu'on vient le plus souvent retoucher. La garde est dans `loadStreams` —
  // l'effet peut repasser sans coût.
  useEffect(() => {
    if (!seen) return;
    for (const { key, choices } of seen) {
      for (const c of choices) {
        if (sel.has(c.project)) loadStreams(key.id, c);
      }
    }
  }, [seen, sel, loadStreams]);

  const all = accounts.flatMap((s) => s.choices);
  const shown = new Set(all.map((c) => c.project));
  const match = (c: Choice) =>
    `${c.scopeName} ${c.name}`.toLowerCase().includes(filter.trim().toLowerCase());

  const toggleProject = (keyId: string, c: Choice) =>
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(c.project)) {
        next.delete(c.project);
      } else {
        next.add(c.project);
        loadStreams(keyId, c);
      }
      return next;
    });

  const toggleStream = (project: string, stream: string) =>
    setPicked((prev) => {
      const mine = new Set(prev[project] ?? []);
      if (mine.has(stream)) mine.delete(stream);
      else mine.add(stream);
      return { ...prev, [project]: mine };
    });

  /**
   * Cochés d'abord — un flux suivi mais absent de la liste fraîche reste
   * visible, sinon on ne pourrait plus le décocher.
   *
   * Son nom retombe alors sur son identifiant, faute de mieux : chez Vercel
   * c'est exactement la branche, et chez Railway c'est un service qui n'existe
   * plus — le voir écrit brut dit précisément ça.
   */
  const streamsOf = (project: string): Stream[] => {
    const known = opts[project] ?? [];
    const extra: Stream[] = [...(picked[project] ?? [])]
      .filter((id) => !known.some((s) => s.id === id))
      .map((id) => ({ id, name: id || t("deploys.anyStream") }));
    return [...extra, ...known];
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
                  {c.scopeName && <span {...cn("scopeName")}>{c.scopeName}</span>}
                </button>

                {/* Ce qu'on suit, sous le projet coché. Rien de coché : rien
                    n'est suivi — cocher le projet ouvre la liste, il ne
                    décide de rien tout seul. */}
                {sel.has(c.project) && (
                  <div {...cn("streams")}>
                    {opts[c.project] === null && (
                      <p {...cn("empty")}>{t("deploys.reading")}</p>
                    )}
                    {streamsOf(c.project).map((s) => (
                      <button
                        key={s.id || "any"}
                        {...cn("choice", "streamRow", {
                          on: picked[c.project]?.has(s.id) ?? false,
                        })}
                        onClick={() => toggleStream(c.project, s.id)}
                      >
                        <span {...cn("box")}>
                          {(picked[c.project]?.has(s.id) ?? false) && (
                            <Check size={11} strokeWidth={2.5} />
                          )}
                        </span>
                        <span {...cn("what")}>{s.name}</span>
                      </button>
                    ))}
                    {(picked[c.project]?.size ?? 0) === 0 &&
                      opts[c.project] !== null && (
                        <p {...cn("empty")}>{t("deploys.nothingPicked")}</p>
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
                    // Les objets, pas les identifiants : c'est leur nom qui
                    // fera celui de la cible, et le rechercher plus tard
                    // supposerait que la liste est encore là.
                    streams: streamsOf(c.project).filter((s) =>
                      picked[c.project]?.has(s.id)
                    ),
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
  /** La cible dont on a demandé la relance une fois : le second clic part. */
  const [arming, setArming] = useState<string | null>(null);
  /** La cible dont la relance est partie et n'a pas encore répondu. */
  const [relaunching, setRelaunching] = useState<string | null>(null);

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

  /** Un guet **en cours** sur cette cible. Un verdict rendu n'en est plus un. */
  const watching = (target: string) =>
    watched.some((w) => !w.outcome && w.target === target);

  /**
   * Le verdict de la modale. Une cible qui n'apparaissait pas dans la liste —
   * sa clé a été oubliée depuis — n'est **pas** désuivie en silence : on ne
   * retire que ce qui a été montré puis décoché.
   *
   * Une cible étant un flux, l'arbitrage se fait **par flux** et non plus par
   * projet : décocher une branche retire sa cible et laisse l'autre intacte,
   * avec son identifiant — donc son guet en cours et sa place à l'écran.
   */
  const applyPick = async (wanted: Wanted[], shown: Set<string>) => {
    setPicking(false);
    const current = targets ?? [];
    // **Le couple projet+flux désigne une cible, et rien d'autre ne le fait.**
    // Encodé plutôt que collé avec un séparateur : un flux Railway porte déjà
    // des barres et peut porter des espaces, et parier sur un caractère qu'il
    // ne contiendra jamais est le genre de pari qu'on perd une fois.
    const at = (project: string, stream: string) => JSON.stringify([project, stream]);
    const want = new Map(
      wanted.flatMap((w) =>
        w.streams.map((s) => [at(w.choice.project, s.id), { choice: w.choice, stream: s }] as const)
      )
    );

    const kept = current.filter(
      (x) => !shown.has(x.project) || want.has(at(x.project, x.stream))
    );
    const known = new Set(kept.map((x) => at(x.project, x.stream)));
    const added: Target[] = [...want.entries()]
      .filter(([k]) => !known.has(k))
      .map(([, w], i) => ({
        id: `${Date.now().toString(36)}-${i}`,
        provider: w.choice.provider,
        // Le projet ET le flux : « boutique » seul ne dirait pas laquelle des
        // deux lignes on regarde.
        name: [w.choice.name, w.stream.name].filter(Boolean).join(" · "),
        scope: w.choice.scope,
        project: w.choice.project,
        stream: w.stream.id,
      }));

    const saved = await invoke<Target[]>("deploys_write", {
      projectId,
      targets: [...kept, ...added],
    }).catch(() => current);
    targetsRef.current = saved;
    setTargets(saved);
    setRows((r) => r.filter((d) => saved.some((x) => x.id === d.target)));
  };

  /** Un déploiement s'ouvre **dans le navigateur du système**, toujours, et
   *  quelle que soit la préférence du projet. Elle dit où ouvrir ce qu'on
   *  développe ici ; un déploiement est en ligne, chez un hébergeur, et c'est
   *  dans le vrai navigateur — sessions, extensions — qu'on le regarde. */
  const look = (d: Deployment) => {
    if (!d.url) return;
    void invoke("open_external", { url: d.url }).catch((e) => setErrors([String(e)]));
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

  // Un premier clic arme, et l'armement retombe tout seul : un second clic
  // trois minutes plus tard n'est plus une confirmation, c'est un autre geste.
  useEffect(() => {
    if (!arming) return;
    const id = window.setTimeout(() => setArming(null), 4_000);
    return () => window.clearTimeout(id);
  }, [arming]);

  /**
   * Relance le dernier déploiement — pour qu'une variable changée chez le
   * fournisseur, ou poussée par un coffre, atteigne enfin le service.
   *
   * **Deux clics, pas un** : c'est une production qui repart, et la ligne
   * entière est déjà un bouton — un clic glissé à côté ne doit rien lancer.
   * Une boîte de confirmation dirait la même chose en couvrant l'écran.
   *
   * Rien n'est montré d'ici sur la suite : la relecture fait apparaître le
   * build neuf, et le sondage « tant qu'un build tourne » prend le relais.
   */
  const relaunch = async (target: string) => {
    if (arming !== target) {
      setArming(target);
      return;
    }
    setArming(null);
    setRelaunching(target);
    try {
      await invoke("deploy_redeploy", { projectId, targetId: target });
      await refresh();
    } catch (e) {
      setErrors([String(e)]);
    } finally {
      setRelaunching(null);
    }
  };

  // Rien tant qu'on ne sait pas s'il y a des cibles : un panneau qui
  // apparaît-disparaît au chargement se lit comme un défaut.
  if (targets === null) return null;

  return (
    <div {...cn(":panel", "Deploys")}>
      {/* Le nom porte le repli, les actions gardent leur cible : deux boutons
          côte à côte dans la ligne du titre, comme la tête des services.
          Posés en flux et non plus au coin — un bouton absolu ne se centre sur
          rien et n'a pas de voisin où se ranger. */}
      <div {...cn(":panel-title", "head", { folded: !open })}>
        <button {...cn("foldName")} onClick={toggle}>
          {/* `:open` et non `open` : la rotation est écrite dans `.chevron` de
              la feuille globale, et un nom sans deux-points est cherché dans
              ce module — introuvable, donc effacé. Le chevron restait couché
              panneau ouvert. */}
          <ChevronRight size={11} strokeWidth={2.25} {...cn(":chevron", { ":open": open })} />
          <Rocket size={12} strokeWidth={1.75} />
          {t("deploys.title")}
          {/* Un build en cours se voit depuis le titre, panneau plié compris :
              c'est précisément l'information qu'on attend après un push. */}
          {active && <StatusDot status="wait" />}
        </button>

        {/* Choisir ce qu'on suit est un réglage, pas une ligne de la liste :
            il vit dans la tête du panneau, et le panneau ne montre plus que
            des déploiements. Sauf vide — là, le cadre en pointillés reste la
            seule chose à faire. */}
        {targets.length > 0 && (
          <>
            <button
              {...cn(":icon", "tool")}
              title={t("deploys.edit")}
              aria-label={t("deploys.edit")}
              onClick={() => setPicking(true)}
            >
              <Pencil size={12} strokeWidth={1.75} />
            </button>
            <button
              {...cn(":icon", "tool")}
              title={t("deploys.refresh")}
              aria-label={t("deploys.refresh")}
              disabled={fetching}
              onClick={() => void refresh()}
            >
              <RefreshCw size={12} strokeWidth={1.75} {...cn({ spin: fetching })} />
            </button>
          </>
        )}
      </div>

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

          {/* **Une ligne par cible**, la plus fraîche en tête et les muettes
              en dernier : le panneau raconte « ce qui vient de se livrer ».
              Une cible étant un flux, il n'y a plus rien à grouper. */}
          {[...targets]
            .sort(
              (a, b) =>
                (rows.find((d) => d.target === b.id)?.created ?? -1) -
                (rows.find((d) => d.target === a.id)?.created ?? -1)
            )
            .map((target) => {
              const d = rows.find((x) => x.target === target.id);
              if (!d) {
                return fetching ? null : (
                  <div key={target.id} {...cn("line")}>
                    <span {...cn("name")}>{target.name}</span>
                    <span {...cn("empty")}>{t("deploys.empty")}</span>
                  </div>
                );
              }
              return (
                <div key={target.id} {...cn("line")}>
                  <button
                    {...cn("row")}
                    // La branche est ici et pas sur la ligne : chez Vercel elle
                    // répète le nom de la cible, chez Railway elle le complète.
                    // En infobulle, elle informe sans jamais faire doublon.
                    title={[d.branch, d.message, d.commit.slice(0, 7), d.url]
                      .filter(Boolean)
                      .join("\n")}
                    onClick={() => look(d)}
                  >
                    <StatusDot status={dotOf(d.state)} />
                    {/* Le nom de la cible d'abord : c'est la ligne « où en est
                        main ? », le message ne fait que la dater. */}
                    <span {...cn("name")}>{target.name}</span>
                    {/* Un agent attend le verdict de cette cible. C'est
                        l'information qui manquait le plus : sans elle, on ne
                        sait pas si quelqu'un d'autre regarde déjà. */}
                    {watching(target.id) && (
                      <span {...cn("watch")} title={t("deploys.watching")}>
                        <Eye size={11} strokeWidth={1.75} />
                      </span>
                    )}
                    <span {...cn("env", { prod: d.env === "production" })}>
                      {t(d.env === "production" ? "deploys.production" : "deploys.preview")}
                    </span>
                    <span {...cn("what")}>{d.message || d.id.slice(0, 7)}</span>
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
                  {/* Pas pendant un build : il prendra lui-même les variables
                      du moment, et un second ferait deux builds pour un. */}
                  {(d.state === "ready" || d.state === "error" || d.state === "canceled") && (
                    <button
                      {...cn(":icon", "relaunch", { armed: arming === target.id })}
                      title={t(arming === target.id ? "deploys.relaunchConfirm" : "deploys.relaunch")}
                      aria-label={t("deploys.relaunch")}
                      disabled={relaunching !== null}
                      onClick={() => void relaunch(target.id)}
                    >
                      <RotateCcw
                        size={12}
                        strokeWidth={1.75}
                        {...cn({ spin: relaunching === target.id })}
                      />
                      {arming === target.id && <span>{t("deploys.relaunchShort")}</span>}
                    </button>
                  )}
                </div>
              );
            })}

          {/* Le cadre en pointillés ne sert qu'au vide : dès qu'une cible est
              suivie, le crayon de la tête dit la même chose sans occuper une
              ligne sous la liste. */}
          {targets.length === 0 && (
            <button {...cn("link")} onClick={() => setPicking(true)}>
              <Plus size={11} strokeWidth={1.75} />
              {t("deploys.add")}
            </button>
          )}
        </>
      )}
    </div>
  );
}
