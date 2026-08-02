import { useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AppWindow,
  ArrowLeft,
  Copy,
  Gauge,
  Info,
  SlidersHorizontal,
  Menu as MenuIcon,
  Minus,
  Settings,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { ipc } from "../ipc";
import getClassName from "../lib/classname";
import styles from "./TitleBar.module.scss";

const cn = getClassName(styles);

/**
 * Barre de titre maison. Les fenêtres sont créées sans décorations natives :
 * tout ce qui est ici est à nous, y compris les boutons système.
 */
export default function TitleBar({
  title,
  waiting = 0,
  onHome,
  onTechnique,
  onUsage,
  onSettings,
  onAbout,
  onPrefs,
  minimal = false,
  center,
  right,
}: {
  title: string;
  /**
   * Ce qui attend un arbitrage. Jamais « combien de tâches tournent » : on ne
   * mesure pas l'activité, seulement ce qui demande quelque chose.
   */
  waiting?: number;
  /** Défini seulement quand la fenêtre affiche un projet. */
  onHome?: () => void;
  /** Ouvre le panneau technique — mémoires et situation. */
  onTechnique?: () => void;
  /**
   * Ouvre la consommation — ce que l'outil a dépensé.
   *
   * Dans le menu et nulle part ailleurs : un coût affiché en permanence
   * deviendrait un score qu'on regarde monter, et la charte §4 s'y oppose. On
   * y va quand on veut savoir, pas quand ça nous interpelle.
   */
  onUsage?: () => void;
  /** Ouvre les paramètres du projet — ce qui ne vit pas dans le dépôt. */
  onSettings?: () => void;
  /** Version, mise a jour, prerequis. Disponible partout, projet ou non. */
  onAbout?: () => void;
  /** Reglages personnels : ils ne voyagent pas avec le projet. */
  onPrefs?: () => void;
  /** Fenêtre secondaire (aperçu) : pas de menu, juste titre et contrôles. */
  minimal?: boolean;
  /**
   * Occupe la zone de glissement. Sert aux onglets de l'aperçu : la barre de
   * titre est perdue pour le contenu, autant qu'elle porte quelque chose.
   */
  center?: ReactNode;
  /** Collé aux boutons système : le sélecteur de mode y vit. */
  right?: ReactNode;
}) {
  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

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
    // Quand la barre porte des onglets, elle devient le cadre de la fenêtre :
    // fond le plus sombre, et l'onglet actif reprend la couleur de ce qu'il y a
    // dessous. C'est ce qui le relie visuellement à sa page.
    <header {...cn("TitleBar", { frame: !!center })}>
      <div {...cn("left")} ref={menuRef}>
        {!minimal && (
          <button
            {...cn("button")}
            aria-label="Menu"
            onClick={() => setMenuOpen((v) => !v)}
          >
            <MenuIcon size={15} strokeWidth={1.75} />
          </button>
        )}

        {menuOpen && !minimal && (
          <div {...cn("menu")} role="menu">
            {/* Ce qui concerne le projet où l'on est — le lieu d'abord. */}
            {onTechnique && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onTechnique();
                }}
              >
                <Wrench size={14} strokeWidth={1.75} />
                Technique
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
                Consommation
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
                Project settings
              </button>
            )}

            {/* Et en dessous, ce qui en sort. La flèche dit qu'on recule d'un
                cran, là où une grille disait seulement « une liste ».
                Pas de trait sur l'accueil : il n'y a rien au-dessus, et un
                séparateur qui ne sépare rien se lit comme un manque. */}
            {(onTechnique || onUsage || onSettings) && <div {...cn("split")} />}

            {onHome && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onHome();
                }}
              >
                <ArrowLeft size={14} strokeWidth={1.75} />
                Projects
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
              New window
              <kbd {...cn("shortcut")}>Ctrl+Maj+N</kbd>
            </button>

            {onPrefs && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onPrefs();
                }}
              >
                <SlidersHorizontal size={14} strokeWidth={1.75} />
                Preferences
              </button>
            )}

            {/* En dernier, et sans condition de projet : c'est ce qu'on ouvre
                quand rien ne marche, y compris sur l'accueil. */}
            {onAbout && (
              <button
                {...cn("item")}
                onClick={() => {
                  setMenuOpen(false);
                  onAbout();
                }}
              >
                <Info size={14} strokeWidth={1.75} />
                About better-vibes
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

      {/* Zone de glissement : ce qui reste libre déplace la fenêtre. */}
      <div {...cn("drag")} data-tauri-drag-region />

      {right}

      <div {...cn("controls")}>
        <button
          {...cn("button")}
          aria-label="Minimise"
          onClick={() => void w.minimize()}
        >
          <Minus size={15} strokeWidth={1.75} />
        </button>
        <button
          {...cn("button")}
          aria-label={maximized ? "Restaurer" : "Agrandir"}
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
          aria-label="Close"
          onClick={() => void w.close()}
        >
          <X size={15} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  );
}
