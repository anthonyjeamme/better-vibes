import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AppWindow, ArrowLeft, Copy, Eye, EyeOff, Footprints, MonitorX, Gauge, Info, LayoutTemplate, Menu as MenuIcon, Minus, Moon, Settings, SlidersHorizontal, Square, Sun, Wrench, X } from "lucide-react";
import { ipc } from "../ipc";
import Account from "./Account";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { setTheme, useTheme, type Theme } from "../store/theme";
import logo from "../assets/logo.svg";
import styles from "./TitleBar.module.scss";

const cn = getClassName(styles);

/** Le navigateur des agents : se pilote-t-il ici, le montre-t-on, combien de pages. */
interface AgentView {
  available: boolean;
  shown: boolean;
  open: number;
}

/**
 * A house title bar. Windows are created without native decorations:
 * everything here is ours, system buttons included.
 */
export default function TitleBar({
  title,
  waiting = 0,
  onHome,
  onTechnique,
  onUsage,
  onTooling,
  onSettings,
  agentBrowser,
  onAbout,
  onPrefs,
  minimal = false,
  onBrand,
  center,
  view,
  right,
}: {
  title: string;
  /**
   * What is awaiting arbitration. Never “how many tasks are running”: we don't
   * measure activity, only what asks for something.
   */
  waiting?: number;
  /** Only set when the window shows a project. */
  onHome?: () => void;
  /** Opens the technical panel — memories and situation. */
  onTechnique?: () => void;
  /**
   * Opens usage — what the tool has spent.
   *
   * In the menu and nowhere else: a cost shown permanently would become a
   * score you watch go up, and charter §4 is against that. You go there when
   * you want to know, not when it hails you.
   */
  onUsage?: () => void;
  /**
   * Opens seeking — what the agent reached for before it knew where to write.
   *
   * Next to usage and for the same reason: two ways of measuring the same tool,
   * both consulted on purpose. Never on display — the §4 rule holds for a count
   * of searches exactly as it does for a cost.
   */
  onTooling?: () => void;
  /** Opens the project settings — what doesn't live in the repository. */
  onSettings?: () => void;
  /**
   * Le projet dont on peut montrer le navigateur des agents. Il travaille
   * invisible ; cette entrée le montre, et la croix de sa fenêtre le recache.
   */
  agentBrowser?: string;
  /** Version, update, prerequisites. Available everywhere, project or not. */
  onAbout?: () => void;
  /** Personal settings: they don't travel with the project. */
  onPrefs?: () => void;
  /** Secondary window (preview): no menu, just the title and the controls. */
  minimal?: boolean;
  /**
   * The house icon, first in the bar: this window looks like a browser, the
   * icon says whose it is. Clicking it leads back to the project's window.
   */
  onBrand?: () => void;
  /**
   * Occupies the drag area. Used by the preview's tabs: the title bar is lost
   * to the content, so it may as well carry something.
   */
  center?: ReactNode;
  /** Juste avant le compte : la bascule colonnes / grille des conversations. */
  view?: ReactNode;
  /** Stuck to the system buttons: the mode switch lives there. */
  right?: ReactNode;
}) {
  const t = useT();
  const theme = useTheme();
  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [agentView, setAgentView] = useState<AgentView | null>(null);

  // Relu à chaque ouverture : la fenêtre se recache aussi par sa croix.
  useEffect(() => {
    if (!menuOpen) return;
    let alive = true;
    invoke<AgentView>("browser_view", { projectId: agentBrowser ?? "" })
      .then((v) => alive && setAgentView(v))
      .catch(() => alive && setAgentView(null));
    return () => {
      alive = false;
    };
  }, [menuOpen, agentBrowser]);

  useEffect(() => {
    const w = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    void w.isMaximized().then(setMaximized);
    void w
      .onResized(() => {
        void w.isMaximized().then(setMaximized);
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setMenuOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [menuOpen]);

  const w = getCurrentWindow();

  return (
    // When the bar carries tabs, it becomes the window's frame: darkest
    // background, and the active tab takes on the colour of what's underneath.
    // That's what visually ties it to its page.
    <header {...cn("TitleBar", { frame: !!center })}>
      <div {...cn("left")} ref={menuRef}>
        {onBrand && (
          <button
            {...cn("button")}
            title={t("app.backToProject")}
            aria-label={t("app.backToProject")}
            onClick={onBrand}
          >
            <img src={logo} alt="" width={16} height={16} draggable={false} />
          </button>
        )}

        {!minimal && (
          <button
            {...cn("button")}
            aria-label={t("app.menu")}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <MenuIcon size={15} strokeWidth={1.75} />
          </button>
        )}

        {menuOpen && !minimal && (
          <div {...cn("menu")} role="menu">
            {/* First, and it isn't a ranking: everything below is *what* you
                open, this is *how* it will look. It's also the one setting you
                flip rather than set — the light of the room changes during the
                day, the language doesn't — so it earns the shortest path. */}
            <div {...cn("theme")} role="group">
              {(["light", "dark"] as Theme[]).map((v) => (
                <button
                  key={v}
                  {...cn("themeOpt", { on: theme === v })}
                  onClick={() => setTheme(v)}
                >
                  {v === "light" ? (
                    <Sun size={13} strokeWidth={1.75} />
                  ) : (
                    <Moon size={13} strokeWidth={1.75} />
                  )}
                  {t(v === "light" ? "prefs.light" : "prefs.dark")}
                </button>
              ))}
            </div>

            <div {...cn("split")} />

            {/* What concerns the project you're in — the place first. */}
            {onTechnique && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onTechnique();
                }}
              >
                <Wrench size={14} strokeWidth={1.75} />
                {t("menu.technique")}
              </button>
            )}

            {onUsage && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onUsage();
                }}
              >
                <Gauge size={14} strokeWidth={1.75} />
                {t("menu.usage")}
              </button>
            )}

            {/* Right after the cost, because it answers the other half of the
                same question: the tokens say *how much*, the searching says
                *what for*. */}
            {onTooling && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onTooling();
                }}
              >
                <Footprints size={14} strokeWidth={1.75} />
                {t("menu.tooling")}
              </button>
            )}

            {onSettings && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onSettings();
                }}
              >
                <Settings size={14} strokeWidth={1.75} />
                {t("menu.settings")}
              </button>
            )}

            {agentBrowser && agentView?.available && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  void invoke("browser_view", { projectId: agentBrowser, show: !agentView.shown });
                }}
              >
                {agentView.shown ? (
                  <EyeOff size={14} strokeWidth={1.75} />
                ) : (
                  <Eye size={14} strokeWidth={1.75} />
                )}
                {t(agentView.shown ? "menu.agentBrowserHide" : "menu.agentBrowser")}
              </button>
            )}

            {/* Tous projets confondus, et donc aussi depuis l'accueil : une fenêtre
                qui gêne ne dit pas de quel projet elle vient. */}
            {!!agentView?.open && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  void invoke("browser_close_agents");
                }}
              >
                <MonitorX size={14} strokeWidth={1.75} />
                {t("menu.agentBrowserClose")}
              </button>
            )}

            {/* La sortie de secours de la mise en page.
              *
              * Les largeurs de panneaux et les poids de colonnes vivent dans le
              * stockage local, et on les règle en tirant une poignée. Quand une
              * de ces poignées devient inatteignable — un panneau réduit à
              * rien, une colonne qui a tout pris — le seul retour possible
              * était de viser ce qu'on ne voyait plus.
              *
              * Une disposition doit **toujours** savoir revenir, et pas
              * seulement par le geste qui l'a cassée. D'où cette entrée, dans le
              * menu, qui ne dépend d'aucun pixel. Elle ne touche que la mise en
              * page : ni les conversations, ni les tâches, ni les réglages. */}
            <div {...cn("split")} />
            <button
              {...cn("item")}
              onClick={() => {
                setMenuOpen(false);
                for (const key of Object.keys(localStorage)) {
                  if (key.startsWith("split:") || key === "conv:weights") {
                    localStorage.removeItem(key);
                  }
                }
                // Rechargé plutôt que remis à zéro à chaud : les largeurs sont
                // lues à l'ouverture des composants, et les rejouer une à une
                // serait une seconde version de la même règle.
                window.location.reload();
              }}
            >
              <LayoutTemplate size={14} strokeWidth={1.75} />
              {t("menu.resetLayout")}
            </button>

            {/* And below it, what leads out of it. The arrow says you're
                stepping back one notch, where a grid only said “a list”.
                No rule on the home screen: there is nothing above, and a
                separator that separates nothing reads as something missing. */}
            {(onTechnique || onUsage || onTooling || onSettings) && (
              <div {...cn("split")} />
            )}

            {onHome && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onHome();
                }}
              >
                <ArrowLeft size={14} strokeWidth={1.75} />
                {t("menu.projects")}
              </button>
            )}

            <button
              {...cn("item")}
              onClick={() => {
                setMenuOpen(false);
                void ipc.newWindow();
              }}
            >
              <AppWindow size={14} strokeWidth={1.75} />
              {t("menu.newWindow")}
              <kbd {...cn("shortcut")}>Ctrl+Maj+N</kbd>
            </button>

            <div {...cn("split")} />

            {onPrefs && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onPrefs();
                }}
              >
                <SlidersHorizontal size={14} strokeWidth={1.75} />
                {t("menu.prefs")}
              </button>
            )}

            {/* Last, and with no project condition: this is what you open when
                nothing works, including on the home screen. */}
            {onAbout && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onAbout();
                }}
              >
                <Info size={14} strokeWidth={1.75} />
                {t("menu.about")}
              </button>
            )}
          </div>
        )}

        {!center && <span {...cn("title")}>{title}</span>}
        {waiting > 0 && (
          <span {...cn("waiting")} title={`${waiting} tâche(s) à valider`}>
            {waiting}
          </span>
        )}
      </div>

      {center}

      {/* Drag area: whatever is left free moves the window. */}
      <div {...cn("drag")} data-tauri-drag-region />

      {/* Le compte, collé à ce qu'on y range à droite : il n'appartient à
          aucun projet, il se voit donc aussi depuis la liste. */}
      {view}

      {!minimal && <Account />}

      {right}

      <div {...cn("controls")}>
        <button
          {...cn("button")}
          aria-label={t("app.minimise")}
          onClick={() => void w.minimize()}
        >
          <Minus size={15} strokeWidth={1.75} />
        </button>
        <button
          {...cn("button")}
          aria-label={t(maximized ? "app.restore" : "app.maximise")}
          onClick={() => void w.toggleMaximize()}
        >
          {maximized ? (
            <Copy size={13} strokeWidth={1.75} />
          ) : (
            <Square size={12} strokeWidth={1.75} />
          )}
        </button>
        <button
          {...cn("button", "danger")}
          aria-label={t("common.close")}
          onClick={() => void w.close()}
        >
          <X size={15} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  );
}
