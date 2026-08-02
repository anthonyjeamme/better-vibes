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
 * Le menu, sans l'enveloppe.
 *
 * Extrait du composant parce que **l'enveloppe est parfois interdite**. Les
 * onglets sont glissables, et `@dnd-kit` borne le glissement au rectangle de
 * `parentElement` : intercaler un élément entre la rangée et l'onglet donne un
 * rectangle nul — celui d'un `display: contents` — et le glissement meurt.
 * Là-bas il faut donc poser le gestionnaire sur l'élément lui-même.
 *
 * Deux contraintes tenues ici, et la seconde est celle qu'on oublie toujours :
 *
 *   - le `className` du parent est **fusionné**, jamais écrasé, pour que
 *     l'enveloppe ne casse pas la mise en page de l'appelant ;
 *   - **le menu ne sort jamais de l'écran.** On le pose — au curseur, ou sous
 *     le bouton qui l'ouvre —, on le mesure une fois rendu, puis on le ramène
 *     dans le cadre. Sinon un menu ouvert en bas à droite se déplierait hors
 *     de vue.
 */
export function useContextMenu(
  options: ContextMenuItem[],
  opts: {
    disabled?: boolean;
    /**
     * S'accrocher au **bouton** plutôt qu'au curseur.
     *
     * Un menu contextuel se pose là où l'on a cliqué : c'est le geste qui
     * désigne l'endroit. Une liste de choix, non — elle appartient au bouton
     * qui la porte, et s'ouvrir à trois pixels près selon où traînait la souris
     * la ferait sautiller d'une fois sur l'autre.
     */
    anchor?: boolean;
  } = {}
): { open: (e: React.MouseEvent) => void; portal: ReactNode } {
  const [at, setAt] = useState<
    { x: number; y: number } | { rect: DOMRect } | null
  >(null);
  const menu = useRef<HTMLDivElement>(null);
  /** Ce qui a ouvert le menu. Ancré seulement : voir `open`. */
  const trigger = useRef<Element | null>(null);

  const close = useCallback(() => {
    setAt(null);
    trigger.current = null;
  }, []);

  const open = (e: React.MouseEvent) => {
    if (opts.disabled || options.length === 0) return;
    e.preventDefault();
    e.stopPropagation();

    // **Recliquer le bouton referme.** Sans ça, la fermeture au clic extérieur
    // se déclenche sur `mousedown`, donc *avant* le `click` du bouton, qui
    // rouvre dans la foulée : le menu clignote et ne se ferme jamais. On garde
    // donc l'élément qui a ouvert, on l'exclut de la fermeture extérieure, et
    // c'est lui qui bascule.
    //
    // Seulement en mode ancré : un clic droit répété sur la même chose doit
    // **déplacer** le menu, pas le fermer.
    if (opts.anchor) {
      if (at) return close();
      trigger.current = e.currentTarget;
      return setAt({ rect: e.currentTarget.getBoundingClientRect() });
    }

    setAt({ x: e.clientX, y: e.clientY });
  };

  // Mesuré puis recalé, avant peinture : sinon on verrait le menu sauter.
  useLayoutEffect(() => {
    if (!at || !menu.current) return;
    const M = 8;
    const r = menu.current.getBoundingClientRect();
    let x: number;
    let y: number;

    if ("rect" in at) {
      const a = at.rect;
      const GAP = 4;
      // En dessous si ça tient, au-dessus sinon — et l'on compare la place
      // réellement disponible des deux côtés plutôt que de basculer dès que
      // ça déborde d'un pixel : près du bas, le dessus est parfois pire.
      const below = window.innerHeight - a.bottom - GAP - M;
      const above = a.top - GAP - M;
      y = r.height <= below || below >= above ? a.bottom + GAP : a.top - r.height - GAP;

      // Aligné à gauche sur le bouton, ramené dans le cadre s'il dépasse.
      x = Math.min(a.left, window.innerWidth - r.width - M);
      // Au moins aussi large que ce qui l'ouvre : un choix plus étroit que son
      // bouton se lit comme une erreur d'affichage.
      menu.current.style.minWidth = `${a.width}px`;
    } else {
      x = at.x;
      y = at.y;
      // On bascule du côté opposé au curseur plutôt que de coller au bord :
      // c'est ce que fait un menu natif, et ça garde le pointeur au coin.
      if (x + r.width > window.innerWidth - M) x = Math.max(M, x - r.width);
      if (y + r.height > window.innerHeight - M) y = Math.max(M, y - r.height);
    }

    // Un menu plus haut que la fenêtre : on le colle en haut, il défilera.
    if (r.height > window.innerHeight - 2 * M) y = M;

    // Positionné en ligne, pas seulement par la feuille de style : rendu dans
    // un portail sur `body`, ce menu ne doit dépendre d'aucun conteneur — et
    // surtout pas se faire rogner par un parent en `overflow: auto`.
    menu.current.style.position = "fixed";
    menu.current.style.left = `${Math.max(M, x)}px`;
    menu.current.style.top = `${Math.max(M, y)}px`;
    menu.current.style.maxHeight = `${window.innerHeight - 2 * M}px`;
    menu.current.style.visibility = "visible";
  }, [at]);

  useEffect(() => {
    if (!at) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      // Le bouton d'ouverture n'est pas « l'extérieur » : c'est lui qui
      // bascule. Sans cette exception, il fermerait ici puis rouvrirait au
      // `click`, et le menu paraîtrait ne jamais se fermer.
      if (menu.current?.contains(t) || trigger.current?.contains(t)) return;
      close();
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

  const portal =
    at &&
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
    );

  return { open, portal };
}

/**
 * Menu contextuel maison, dans son enveloppe.
 *
 * On a désactivé le menu natif partout : c'est donc à nous de le remplacer là
 * où il a un sens, et nulle part ailleurs. L'enveloppe est en `display:
 * contents`, donc invisible à la mise en page — mais pas au DOM, d'où le hook
 * ci-dessus pour les rares endroits où même ça gêne.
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
  const { open, portal } = useContextMenu(options, { disabled });

  return (
    <>
      <div {...cn("Anchor").merge(className)} onContextMenu={open}>
        {children}
      </div>
      {portal}
    </>
  );
}
