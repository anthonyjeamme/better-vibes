import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  FolderInput,
  FolderMinus,
  FolderPlus,
  Image,
  Pencil,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../ipc";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import type { Project } from "../types";
import ContextMenu from "../components/ContextMenu";
import { usePrefs } from "../store/prefs";
import { PROJECTS, enabledProjects, remote, useRemote } from "../store/remote";
import logo from "../assets/logo.svg";
import styles from "./Launcher.module.scss";

const cn = getClassName(styles);

const STALE_DAYS = 30;
const DAY = 86_400_000;

function relativeDate(ts: number | null): string {
  if (!ts) return translate("time.never");
  const days = Math.floor((Date.now() - ts) / DAY);
  if (days <= 0) return translate("time.today");
  if (days === 1) return translate("time.yesterday");
  if (days < 7) return translate("time.days", { n: days });
  if (days < 30) return translate("time.weeks", { n: Math.floor(days / 7) });
  if (days < 365) return translate("time.months", { n: Math.floor(days / 30) });
  return translate("time.years", { n: Math.floor(days / 365) });
}

function initials(name: string): string {
  const parts = name.split(/[\s\-_.]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export default function Launcher({ onOpen }: { onOpen: (p: Project) => void }) {
  const t = useT();
  // `null` = not loaded yet. Distinct from `[]` = loaded and empty.
  // Without that distinction, the “No projects” screen flickers at startup.
  const [loaded, setLoaded] = useState<Project[] | null>(null);
  const projects = loaded ?? [];
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  /**
   * The group whose name is being written.
   *
   * It lives here rather than in the section: creating a group from a project
   * must open **the section's** field, which doesn't exist yet at the moment of
   * the click. The parent is the one that sees both.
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
   * Opens in the current window — the default gesture. If the project is
   * already open elsewhere, Rust raises that window and we don't move.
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
   * Open a folder, and file it straight away if it comes from a group.
   *
   * Adding from a group and then having to move it there would be two gestures
   * for one intent — we said *where*, by clicking on it.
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
   * The groups, **derived from the projects**.
   *
   * There is no list of groups somewhere: a group exists because a project
   * claims it, and disappears when the last one leaves. Nothing to create,
   * nothing to delete, nothing that can stay empty.
   */
  const groups = useMemo(() => {
    const by = new Map<string, Project[]>();
    for (const p of active) {
      const g = p.group?.trim() || "";
      if (!by.has(g)) by.set(g, []);
      by.get(g)!.push(p);
    }
    // Named groups first, alphabetically; whatever is filed nowhere brings up
    // the rear — it's the filing queue.
    return [...by.entries()].sort(([a], [b]) =>
      a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, "fr")
    );
  }, [active]);

  /** Every known group name, to offer somewhere to file. */
  const known = useMemo(
    () =>
      [...new Set(projects.map((p) => p.group?.trim()).filter(Boolean))].sort(
        (a, b) => a!.localeCompare(b!, "fr")
      ) as string[],
    [projects]
  );

  // The machine proposes, the human promotes. We never archive on our own.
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
            placeholder={t("launcher.filter")}
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
          />
          {/* No label: the folder icon is unambiguous, and the text unbalanced a
              row whose field is the main object. */}
          <button
            {...cn("open")}
            onClick={() => void add()}
            disabled={busy}
            title={t("launcher.add")}
            aria-label={t("launcher.add")}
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
            <p>{t("launcher.noProjects")}</p>
            <p {...cn("emptyText")}>{t("launcher.noProjectsHint")}</p>
            <button
              {...cn(":btn", ":primary")}
              onClick={() => void add()}
              disabled={busy}
            >
              <FolderPlus size={14} strokeWidth={1.75} />
              {t("launcher.openFolder")}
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
            title={t("launcher.archived")}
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
  /** The group's name, when the section is one — the others aren't renamed. */
  group?: string;
  /** Add a project **to this section**. Absent = section can't be fed. */
  onAdd?: () => void;
  renaming?: boolean;
  onRename?: () => void;
  onRenamed?: (to: string) => void;
  children: React.ReactNode;
}) {
  const t = useT();
  const clickable = Boolean(props.onToggle);

  // The title **is** the field while you write: no box over the top, the list
  // doesn't move, and you see what you're renaming above its content.
  const heading = props.renaming ? (
    <input
      {...cn("rename")}
      autoFocus
      defaultValue={props.title}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => props.onRenamed?.(e.currentTarget.value.trim())}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        // Escape hands back without changing anything: we put the original
        // name back.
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
      {/* The title is the only place that designates a section: so that's where
          you act on it. On “Projects”, add without filing — which is exactly
          what the absence of a group means. */}
      {props.onAdd && !props.renaming ? (
        <ContextMenu
          options={[
            {
              label: t("launcher.add"),
              icon: <FolderPlus size={12} strokeWidth={1.75} />,
              onSelect: props.onAdd,
            },
            ...(props.group
              ? [
                  "separator" as const,
                  {
                    label: t("launcher.renameGroup"),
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
 * A project's icon, taken from the project.
 *
 * Asked for per row rather than in bulk: the list shows straight away and the
 * chips fill in as they come. The initials hold the place meanwhile — and stay,
 * for projects with no image.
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
    // `onIcon` changes on every render of the parent: following it would restart
    // the read in a loop. The project's identity is the only real dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id]);

  return (
    <div {...cn("chip", { image: !!icon.src })} data-accent={p.accent}>
      {icon.src ? <img src={icon.src} alt="" /> : initials(p.name)}
    </div>
  );
}

/** A project's icon, and whether it was chosen or found. */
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
  /** The groups already in use — you file into one rather than rewrite it. */
  groups: string[];
  onOpen: (p: Project) => void;
  onChange: (next: Project[]) => void;
  /** The group has just been created: its title is what must open for writing. */
  onNewGroup: (name: string) => void;
}) {
  const t = useT();
  const archived = p.status !== "active";
  const current = p.group?.trim() || "";
  const [icon, setIcon] = useState<ProjectIconState>({
    src: null,
    custom: false,
  });
  const [renaming, setRenaming] = useState(false);
  const signedIn = Boolean(useRemote().email);
  const remoteOn = enabledProjects(usePrefs()[PROJECTS]).includes(p.id);

  const move = (group: string) => void ipc.setGroup(p.id, group).then(onChange);

  /**
   * Creating a group means filing the project into it — there's nothing else to
   * create.
   *
   * We do it straight away, with a provisional name, and it's the section's
   * title that opens for writing. Asking for the name first meant typing into a
   * field placed on a project row, to name a section you couldn't see yet.
   */
  const newGroup = () => {
    const base = translate("launcher.newGroup");
    let name = base;
    for (let n = 2; groups.includes(name); n++) name = `${base} ${n}`;
    void ipc.setGroup(p.id, name).then((next) => {
      onChange(next);
      onNewGroup(name);
    });
  };

  return (
    // Opening is the common gesture, and it doesn't need a button of its own.
    // What's left — archive, remove — is rare and goes under right-click: four
    // icons on every row put them on the same footing as opening, when you
    // hardly ever touch them.
    <ContextMenu
      className={styles.cell}
      options={[
        {
          label: t("launcher.rename"),
          icon: <Pencil size={12} strokeWidth={1.75} />,
          onSelect: () => setRenaming(true),
        },
        {
          label: t(icon.custom ? "launcher.changeIcon" : "launcher.chooseIcon"),
          icon: <Image size={12} strokeWidth={1.75} />,
          onSelect: () =>
            void invoke<ProjectIconState>("project_pick_icon", {
              projectId: p.id,
            })
              .then(setIcon)
              .catch(() => {}),
        },
        // Offered only if there is something to remove: on an icon found in the
        // project, the action would have no effect.
        ...(icon.custom
          ? [
              {
                label: t("launcher.removeIcon"),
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
        // Seulement connecté : sans compte, le téléphone n'a rien pour le voir.
        ...(signedIn
          ? [
              "separator" as const,
              {
                label: t(remoteOn ? "remote.disable" : "remote.enable"),
                icon: <Smartphone size={12} strokeWidth={1.75} />,
                onSelect: () => remote.toggle(p.id, !remoteOn),
              },
            ]
          : []),
        "separator" as const,
        // A project is filed into an existing group with one click; creating one
        // means writing it, so a field — but that's the rare case.
        ...groups
          .filter((g) => g !== current)
          .map((g) => ({
            label: t("launcher.moveTo", { group: g }),
            icon: <FolderInput size={12} strokeWidth={1.75} />,
            onSelect: () => move(g),
          })),
        {
          label: t("launcher.newGroup"),
          icon: <FolderPlus size={12} strokeWidth={1.75} />,
          onSelect: newGroup,
        },
        ...(current
          ? [
              {
                label: t("launcher.removeFromGroup"),
                icon: <FolderMinus size={12} strokeWidth={1.75} />,
                onSelect: () => move(""),
              },
            ]
          : []),
        "separator" as const,
        {
          label: t(archived ? "launcher.unarchive" : "launcher.archive"),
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
          label: t("launcher.removeFromList"),
          icon: <X size={12} strokeWidth={1.75} />,
          danger: true,
          onSelect: () => void ipc.forget(p.id).then(onChange),
        },
      ]}
    >
      {/* While renaming, the row stops being a button: a field inside a button
          would have its clicks stolen, and would open the project on the first
          attempt to place the cursor. Same classes, so nothing moves. */}
      {renaming ? (
        // The row keeps **exactly** its structure: chip, two lines of text,
        // date. Only the name becomes a field, and its frame overflows into
        // negative margins so as not to gain a pixel of height.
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
            {remoteOn && (
              <Smartphone
                {...cn("remote")}
                size={12}
                strokeWidth={1.75}
                aria-label={t("remote.projects")}
              />
            )}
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
