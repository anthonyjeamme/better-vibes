import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import getClassName from "../lib/classname";
import styles from "./ContextMenu.module.scss";

const cn = getClassName(styles);

export interface ContextMenuOption {
  label: string;
  onSelect: () => void;
  icon?: ReactNode;
  /** Action destructrice : elle se signale, et elle se place en dernier. */
  danger?: boolean;
  disabled?: boolean;
}

export type ContextMenuItem = ContextMenuOption | "separator";

/**
 * Menu contextuel maison.
 *
 * On a désactivé le menu natif partout : c'est donc à nous de le remplacer là
 * où il a un sens, et nulle part ailleurs.
 *
 * Deux contraintes tenues ici, et la seconde est celle qu'on oublie toujours :
 *
 *   - le `className` du parent est **fusionné**, jamais écrasé, pour que
 *     l'enveloppe ne casse pas la mise en page de l'appelant ;
 *   - **le menu ne sort jamais de l'écran.** On le pose au curseur, on le
 *     mesure une fois rendu, puis on le ramène dans le cadre — un menu ouvert
 *     en bas à droite se déplierait sinon hors de vue.
 */
export default function ContextMenu({
  options,
  children,
  className,
  disabled = false,
}: {
  options: ContextMenuItem[];
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const menu = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setAt(null), []);

  const open = (e: React.MouseEvent) => {
    if (disabled || options.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    setAt({ x: e.clientX, y: e.clientY });
  };

  // Mesuré puis recalé, avant peinture : sinon on verrait le menu sauter.
  useLayoutEffect(() => {
    if (!at || !menu.current) return;
    const M = 8;
    const r = menu.current.getBoundingClientRect();
    let { x, y } = at;

    // On bascule du côté opposé au curseur plutôt que de coller au bord :
    // c'est ce que fait un menu natif, et ça garde le pointeur au coin.
    if (x + r.width > window.innerWidth - M) x = Math.max(M, x - r.width);
    if (y + r.height > window.innerHeight - M) y = Math.max(M, y - r.height);

    // Un menu plus haut que la fenêtre : on le colle en haut, il défilera.
    if (r.height > window.innerHeight - 2 * M) y = M;

    // Positionné en ligne, pas seulement par la feuille de style : rendu dans
    // un portail sur `body`, ce menu ne doit dépendre d'aucun conteneur — et
    // surtout pas se faire rogner par un parent en `overflow: auto`.
    menu.current.style.position = "fixed";
    menu.current.style.left = `${x}px`;
    menu.current.style.top = `${y}px`;
    menu.current.style.maxHeight = `${window.innerHeight - 2 * M}px`;
    menu.current.style.visibility = "visible";
  }, [at]);

  useEffect(() => {
    if (!at) return;
    const away = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", key, true);
    // Tout ce qui déplace le contenu sous le menu le rend faux : on ferme.
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", away, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [at, close]);

  return (
    <>
      <div {...cn("Anchor").merge(className)} onContextMenu={open}>
        {children}
      </div>

      {at &&
        createPortal(
          <div {...cn("Menu")} ref={menu} role="menu">
            {options.map((o, i) =>
              o === "separator" ? (
                <div key={i} {...cn("separator")} />
              ) : (
                <button
                  key={i}
                  {...cn("item", { danger: o.danger })}
                  disabled={o.disabled}
                  onClick={() => {
                    close();
                    o.onSelect();
                  }}
                >
                  {o.icon && <span {...cn("icon")}>{o.icon}</span>}
                  {o.label}
                </button>
              )
            )}
          </div>,
          document.body
        )}
    </>
  );
}
