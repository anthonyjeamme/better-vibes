import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  FolderInput,
  FolderMinus,
  FolderPlus,
  Image,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../ipc";
import getClassName from "../lib/classname";
import type { Project } from "../types";
import ContextMenu from "../components/ContextMenu";
import logo from "../assets/logo.svg";
import styles from "./Launcher.module.scss";

const cn = getClassName(styles);

const STALE_DAYS = 30;
const DAY = 86_400_000;

function relativeDate(ts: number | null): string {
  if (!ts) return "never opened";
  const days = Math.floor((Date.now() - ts) / DAY);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function initials(name: string): string {
  const parts = name.split(/[\s\-_.]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export default function Launcher({ onOpen }: { onOpen: (p: Project) => void }) {
  // `null` = pas encore chargé. Distinct de `[]` = chargé et vide.
  // Sans cette distinction, l'écran « Aucun projet » clignote au démarrage.
  const [loaded, setLoaded] = useState<Project[] | null>(null);
  const projects = loaded ?? [];
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  /**
   * Le groupe dont on est en train d'écrire le nom.
   *
   * Il vit ici plutôt que dans la section : créer un groupe depuis un projet
   * doit ouvrir le champ **de la section**, qui n'existe pas encore au moment
   * du clic. C'est le parent qui les voit tous les deux.
   */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setLoaded(await ipc.listProjects());
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * Ouvre dans la fenêtre courante — le geste par défaut. Si le projet est
   * déjà ouvert ailleurs, Rust remonte cette fenêtre-là et on ne bouge pas.
   */
  const open = useCallback(
    async (p: Project) => {
      const outcome = await ipc.openProject(p.id);
      if (outcome.focusedElsewhere || !outcome.project) return;
      onOpen(outcome.project);
    },
    [onOpen]
  );

  /**
   * Ouvrir un dossier, et le ranger tout de suite s'il vient d'un groupe.
   *
   * Ajouter depuis un groupe et devoir ensuite l'y déplacer serait deux gestes
   * pour une seule intention — on a dit *où*, en cliquant dessus.
   */
  const add = useCallback(
    async (group?: string) => {
      setBusy(true);
      try {
        const p = await ipc.pickProject();
        if (p && group) await ipc.setGroup(p.id, group);
        await refresh();
        if (p) await open(p);
      } finally {
        setBusy(false);
      }
    },
    [refresh, open]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
    );
  }, [projects, query]);

  const active = filtered.filter((p) => p.status === "active");
  const archived = filtered.filter((p) => p.status === "archived");

  /**
   * Les groupes, **déduits des projets**.
   *
   * Il n'y a pas de liste de groupes quelque part : un groupe existe parce
   * qu'un projet s'en réclame, et disparaît quand le dernier le quitte. Rien à
   * créer, rien à supprimer, rien qui puisse rester vide.
   */
  const groups = useMemo(() => {
    const by = new Map<string, Project[]>();
    for (const p of active) {
      const g = p.group?.trim() || "";
      if (!by.has(g)) by.set(g, []);
      by.get(g)!.push(p);
    }
    // Les groupes nommés d'abord, par ordre alphabétique ; ce qui n'est rangé
    // nulle part ferme la marche — c'est la file d'attente du rangement.
    return [...by.entries()].sort(([a], [b]) =>
      a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, "fr")
    );
  }, [active]);

  /** Tous les noms de groupe connus, pour proposer où ranger. */
  const known = useMemo(
    () =>
      [...new Set(projects.map((p) => p.group?.trim()).filter(Boolean))].sort(
        (a, b) => a!.localeCompare(b!, "fr")
      ) as string[],
    [projects]
  );

  // La machine propose, l'humain promeut. On n'archive jamais tout seul.
  const stale = projects.filter(
    (p) =>
      p.status === "active" &&
      !p.missing &&
      (p.lastOpenedAt === null || Date.now() - p.lastOpenedAt > STALE_DAYS * DAY)
  );
  const missing = projects.filter((p) => p.missing && p.status === "active");

  const archiveAll = async (list: Project[]) => {
    let next = projects;
    for (const p of list) next = await ipc.setStatus(p.id, "archived");
    setLoaded(next);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setQuery("");
      return;
    }
  };

  return (
    <div {...cn("Launcher")} onKeyDown={onKeyDown} tabIndex={-1}>
      <header {...cn("head")}>
        <div {...cn("brand")}>
          <img {...cn("logo")} src={logo} alt="" />
          <span {...cn("wordmark")}>Better Vibes</span>
        </div>

        <div {...cn("tools")}>
          <input
            {...cn("search")}
            placeholder="Filter…"
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
          />
          {/* Sans libellé : l'icône de dossier est sans ambiguïté, et le texte
              déséquilibrait une ligne dont le champ est l'objet principal. */}
          <button
            {...cn("open")}
            onClick={() => void add()}
            disabled={busy}
            title="Add a project…"
            aria-label="Add a project…"
          >
            <FolderPlus size={16} strokeWidth={1.75} />
          </button>
        </div>
      </header>

      <main {...cn("body")}>
        {missing.length > 0 && (
          <Suggestion
            tone="warn"
            text={`${missing.length} project${missing.length > 1 ? "s" : ""} whose folder is gone`}
            action="Forget"
            onAction={async () => {
              let next = projects;
              for (const p of missing) next = await ipc.forget(p.id);
              setLoaded(next);
            }}
          />
        )}

        {stale.length > 0 && (
          <Suggestion
            text={`${stale.length} project${stale.length > 1 ? "s" : ""} untouched for over ${STALE_DAYS} days`}
            action="Archive"
            onAction={() => archiveAll(stale)}
          />
        )}

        {loaded !== null && loaded.length === 0 && (
          <div {...cn("empty")}>
            <p>No projects yet.</p>
            <p {...cn("emptyText")}>
              A project is a folder. Open one and it lands here.
            </p>
            <button
              {...cn(":btn", ":primary")}
              onClick={() => void add()}
              disabled={busy}
            >
              <FolderPlus size={14} strokeWidth={1.75} />
              Open a folder…
            </button>
          </div>
        )}


        {groups.map(([name, list]) => (
          <Section
            key={name || "—"}
            title={name || "Projects"}
            count={list.length}
            group={name || undefined}
            onAdd={() => void add(name)}
            renaming={renaming === name && !!name}
            onRename={() => setRenaming(name)}
            onRenamed={(to) => {
              setRenaming(null);
              if (to && to !== name) void ipc.renameGroup(name, to).then(setLoaded);
            }}
          >
            {list.map((p) => (
              <Row
                key={p.id}
                p={p}
                groups={known}
                onOpen={open}
                onChange={setLoaded}
                onNewGroup={setRenaming}
              />
            ))}
          </Section>
        ))}

        {archived.length > 0 && (
          <Section
            title="Archived"
            count={archived.length}
            collapsed={!showArchived}
            onToggle={() => setShowArchived((v) => !v)}
          >
            {archived.map((p) => (
              <Row
                key={p.id}
                p={p}
                groups={known}
                onOpen={open}
                onChange={setLoaded}
                onNewGroup={setRenaming}
              />
            ))}
          </Section>
        )}
      </main>

    </div>
  );
}

function Suggestion(props: {
  tone?: "warn";
  text: string;
  action: string;
  onAction: () => void;
}) {
  return (
    <div {...cn("suggestion", { tone: props.tone })}>
      <span>{props.text}</span>
      <button {...cn(":btn", ":ghost", ":sm")} onClick={props.onAction}>
        {props.action}
      </button>
    </div>
  );
}

function Section(props: {
  title: string;
  count?: number;
  collapsed?: boolean;
  onToggle?: () => void;
  /** Le nom du groupe, quand la section en est un — les autres ne se renomment pas. */
  group?: string;
  /** Ajouter un projet **dans cette section**. Absent = section non nourrissable. */
  onAdd?: () => void;
  renaming?: boolean;
  onRename?: () => void;
  onRenamed?: (to: string) => void;
  children: React.ReactNode;
}) {
  const clickable = Boolean(props.onToggle);

  // Le titre **est** le champ pendant qu'on écrit : pas de boîte par-dessus, la
  // liste ne bouge pas, et on voit ce qu'on renomme au-dessus de son contenu.
  const heading = props.renaming ? (
    <input
      {...cn("rename")}
      autoFocus
      defaultValue={props.title}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => props.onRenamed?.(e.currentTarget.value.trim())}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        // Échap rend la main sans rien changer : on repasse le nom d'origine.
        if (e.key === "Escape") props.onRenamed?.(props.title);
      }}
    />
  ) : (
    <h2 {...cn("sectionTitle", { clickable })} onClick={props.onToggle}>
      {clickable &&
        (props.collapsed ? (
          <ChevronDown size={11} strokeWidth={2.5} />
        ) : (
          <ChevronUp size={11} strokeWidth={2.5} />
        ))}
      {props.title}
      {props.count !== undefined && (
        <span {...cn("count")}>{props.count}</span>
      )}
    </h2>
  );

  return (
    <section {...cn("section")}>
      {/* Le titre est le seul endroit qui désigne une section : c'est donc là
          qu'on agit dessus. Sur « Projects », ajouter sans ranger — ce qui est
          exactement le sens de l'absence de groupe. */}
      {props.onAdd && !props.renaming ? (
        <ContextMenu
          options={[
            {
              label: "Add a project…",
              icon: <FolderPlus size={12} strokeWidth={1.75} />,
              onSelect: props.onAdd,
            },
            ...(props.group
              ? [
                  "separator" as const,
                  {
                    label: "Rename group",
                    icon: <Pencil size={12} strokeWidth={1.75} />,
                    onSelect: () => props.onRename?.(),
                  },
                ]
              : []),
          ]}
        >
          {heading}
        </ContextMenu>
      ) : (
        heading
      )}
      {!props.collapsed && <div {...cn("rows")}>{props.children}</div>}
    </section>
  );
}

/**
 * L'icône d'un projet, prise dans le projet.
 *
 * Demandée par ligne plutôt qu'en bloc : la liste s'affiche tout de suite et
 * les pastilles se remplissent au fur et à mesure. Les initiales tiennent la
 * place en attendant — et restent, pour les projets qui n'ont pas d'image.
 */
function ProjectIcon({
  p,
  icon,
  onIcon,
}: {
  p: Project;
  icon: ProjectIconState;
  onIcon: (i: ProjectIconState) => void;
}) {
  useEffect(() => {
    let alive = true;
    void invoke<ProjectIconState>("project_icon", { projectId: p.id })
      .then((v) => alive && onIcon(v))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // `onIcon` change à chaque rendu du parent : le suivre relancerait la
    // lecture en boucle. L'identité du projet est la seule vraie dépendance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id]);

  return (
    <div {...cn("chip", { image: !!icon.src })} data-accent={p.accent}>
      {icon.src ? <img src={icon.src} alt="" /> : initials(p.name)}
    </div>
  );
}

/** L'icône d'un projet, et si elle a été choisie ou trouvée. */
interface ProjectIconState {
  src: string | null;
  custom: boolean;
}

function Row({
  p,
  groups,
  onOpen,
  onChange,
  onNewGroup,
}: {
  p: Project;
  /** Les groupes déjà utilisés — on range dedans plutôt que d'en réécrire un. */
  groups: string[];
  onOpen: (p: Project) => void;
  onChange: (next: Project[]) => void;
  /** Le groupe vient d'être créé : c'est son titre qu'il faut ouvrir en écriture. */
  onNewGroup: (name: string) => void;
}) {
  const archived = p.status !== "active";
  const current = p.group?.trim() || "";
  const [icon, setIcon] = useState<ProjectIconState>({
    src: null,
    custom: false,
  });
  const [renaming, setRenaming] = useState(false);

  const move = (group: string) => void ipc.setGroup(p.id, group).then(onChange);

  /**
   * Créer un groupe, c'est y ranger le projet — il n'y a rien d'autre à créer.
   *
   * On le fait tout de suite, avec un nom provisoire, et c'est le titre de la
   * section qui s'ouvre en écriture. Demander le nom d'abord obligeait à taper
   * dans un champ posé sur une ligne de projet, pour nommer une section qu'on
   * ne voyait pas encore.
   */
  const newGroup = () => {
    const base = "New group";
    let name = base;
    for (let n = 2; groups.includes(name); n++) name = `${base} ${n}`;
    void ipc.setGroup(p.id, name).then((next) => {
      onChange(next);
      onNewGroup(name);
    });
  };

  return (
    // Ouvrir est le geste courant, et il n'a pas besoin d'un bouton pour lui.
    // Ce qui reste — archiver, retirer — est rare et se range au clic droit :
    // quatre icônes sur chaque ligne les mettaient au même rang que l'ouverture
    // alors qu'on ne les touche presque jamais.
    <ContextMenu
      className={styles.cell}
      options={[
        {
          label: "Rename",
          icon: <Pencil size={12} strokeWidth={1.75} />,
          onSelect: () => setRenaming(true),
        },
        {
          label: icon.custom ? "Change icon…" : "Choose an icon…",
          icon: <Image size={12} strokeWidth={1.75} />,
          onSelect: () =>
            void invoke<ProjectIconState>("project_pick_icon", {
              projectId: p.id,
            })
              .then(setIcon)
              .catch(() => {}),
        },
        // Proposé seulement s'il y a quelque chose à retirer : sur une icône
        // trouvée dans le projet, l'action n'aurait aucun effet.
        ...(icon.custom
          ? [
              {
                label: "Remove chosen icon",
                icon: <Trash2 size={12} strokeWidth={1.75} />,
                onSelect: () =>
                  void invoke<ProjectIconState>("project_clear_icon", {
                    projectId: p.id,
                  })
                    .then(setIcon)
                    .catch(() => {}),
              },
            ]
          : []),
        "separator" as const,
        // Un projet se range dans un groupe existant en un clic ; en créer un
        // demande de l'écrire, donc un champ — mais c'est le cas rare.
        ...groups
          .filter((g) => g !== current)
          .map((g) => ({
            label: `Move to “${g}”`,
            icon: <FolderInput size={12} strokeWidth={1.75} />,
            onSelect: () => move(g),
          })),
        {
          label: "New group",
          icon: <FolderPlus size={12} strokeWidth={1.75} />,
          onSelect: newGroup,
        },
        ...(current
          ? [
              {
                label: "Remove from group",
                icon: <FolderMinus size={12} strokeWidth={1.75} />,
                onSelect: () => move(""),
              },
            ]
          : []),
        "separator" as const,
        {
          label: archived ? "Unarchive" : "Archive",
          icon: archived ? (
            <ChevronUp size={12} strokeWidth={1.75} />
          ) : (
            <ChevronDown size={12} strokeWidth={1.75} />
          ),
          onSelect: () =>
            void ipc
              .setStatus(p.id, archived ? "active" : "archived")
              .then(onChange),
        },
        "separator",
        {
          label: "Remove from list",
          icon: <X size={12} strokeWidth={1.75} />,
          danger: true,
          onSelect: () => void ipc.forget(p.id).then(onChange),
        },
      ]}
    >
      {/* Pendant le renommage la ligne cesse d'être un bouton : un champ dans un
          bouton se ferait voler ses clics, et ouvrirait le projet à la première
          tentative de placer le curseur. Mêmes classes, donc rien ne bouge. */}
      {renaming ? (
        // La ligne garde **exactement** sa structure : pastille, deux lignes de
        // texte, date. Seul le nom devient un champ, et son cadre déborde en
        // marges négatives pour ne pas gagner un pixel de hauteur.
        <div {...cn("row", { missing: p.missing })}>
          <ProjectIcon p={p} icon={icon} onIcon={setIcon} />

          <div {...cn("main")}>
            <input
              {...cn("renameName")}
              autoFocus
              defaultValue={p.name}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => {
                const to = e.currentTarget.value.trim();
                setRenaming(false);
                if (to && to !== p.name) void ipc.rename(p.id, to).then(onChange);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  e.currentTarget.value = p.name;
                  e.currentTarget.blur();
                }
              }}
            />
            <span {...cn("path")}>{p.path}</span>
          </div>

          <span {...cn("date")}>{relativeDate(p.lastOpenedAt)}</span>
        </div>
      ) : (
      <button
        {...cn("row", { missing: p.missing })}
        onClick={() => onOpen(p)}
      >
        <ProjectIcon p={p} icon={icon} onIcon={setIcon} />

        <div {...cn("main")}>
          <span {...cn("name")}>
            {p.name}
            {p.missing && <span {...cn("tag", "warn")}>missing</span>}
          </span>
          <span {...cn("path")}>{p.path}</span>
        </div>

        <span {...cn("date")}>{relativeDate(p.lastOpenedAt)}</span>
      </button>
      )}
    </ContextMenu>
  );
}
