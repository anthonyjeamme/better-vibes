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

/** Le menu ne dépasse pas ça : au-delà, il défile. */
const TALL = 400;

export interface ContextMenuOption {
  label: string;
  onSelect: () => void;
  icon?: ReactNode;
  /** A destructive action: it signals itself, and it goes last. */
  danger?: boolean;
  disabled?: boolean;
}

export type ContextMenuItem = ContextMenuOption | "separator";

/**
 * The menu, without the wrapper.
 *
 * Extracted from the component because **the wrapper is sometimes forbidden**.
 * Tabs are draggable, and `@dnd-kit` bounds the drag to `parentElement`'s
 * rectangle: slipping an element between the row and the tab gives a null
 * rectangle — that of a `display: contents` — and the drag dies. Over there the
 * handler has to be put on the element itself.
 *
 * Two constraints held here, and the second is the one always forgotten:
 *
 *   - the parent's `className` is **merged**, never overwritten, so the wrapper
 *     doesn't break the caller's layout;
 *   - **the menu never leaves the screen.** We place it — at the cursor, or
 *     under the button that opens it —, measure it once rendered, then bring it
 *     back inside the frame. Otherwise a menu opened in the bottom right would
 *     unfold out of view.
 */
export function useContextMenu(
  options: ContextMenuItem[],
  opts: {
    disabled?: boolean;
    /**
     * Anchoring to the **button** rather than to the cursor.
     *
     * A context menu goes where you clicked: the gesture designates the spot. A
     * list of choices doesn't — it belongs to the button carrying it, and
     * opening three pixels off depending on where the mouse was sitting would
     * make it jitter from one time to the next.
     */
    anchor?: boolean;
    /**
     * Prévenu quand il s'en va, **par quelque moyen que ce soit**.
     *
     * Un menu se referme de six façons — Échap, un clic dehors, un défilement,
     * un redimensionnement, la fenêtre qui perd le focus, un choix — et seule
     * la dernière passe par l'appelant. Sans ce rappel, une surface qui tient
     * un état pendant que le menu est ouvert (ce qu'on a tapé pour filtrer, par
     * exemple) le garde pour toujours après une fermeture qu'elle n'a pas vue.
     */
    onClose?: () => void;
    /**
     * Something to read above the choices.
     *
     * A menu is a list of verbs; sometimes the thing you're about to act on has
     * to be described first — how full it is, what it cost. Rather than a
     * second popover with its own placement, its own dismissal and its own
     * bugs, the menu takes a head: it keeps owning where it opens and when it
     * closes, and the caller owns what it says.
     */
    head?: ReactNode;
  } = {}
): {
  open: (e: React.MouseEvent) => void;
  /**
   * Ouvrir à un point, sans geste de souris.
   *
   * Pour ce qui n'est pas déclenché par un clic — une touche, par exemple. La
   * garde sur le nombre d'entrées n'est **pas** reprise ici : l'appelant vient
   * souvent de les charger, et les lire depuis cette fermeture donnerait celles
   * du rendu précédent, c'est-à-dire aucune. C'est donc à lui de ne pas ouvrir
   * sur du vide, et il est le seul à pouvoir le savoir.
   */
  openAt: (x: number, y: number) => void;
  portal: ReactNode;
} {
  const [at, setAt] = useState<
    { x: number; y: number } | { rect: DOMRect } | null
  >(null);
  const menu = useRef<HTMLDivElement>(null);
  /** What opened the menu. Anchored only: see `open`. */
  const trigger = useRef<Element | null>(null);

  /**
   * L'entrée mise en avant, celle qu'Entrée choisit.
   *
   * **Toujours une, dès l'ouverture.** Un menu ouvert sans rien de désigné
   * demande une flèche avant de rendre le moindre service ; ici la première
   * entrée est déjà la réponse, et pour une liste filtrée en tapant, c'est
   * presque toujours la bonne.
   */
  const [hot, setHot] = useState(0);

  /** Les rangs qu'on peut atteindre : ni les traits, ni ce qui est éteint. */
  const reachable = options.flatMap((o, i) =>
    o !== "separator" && !o.disabled ? [i] : []
  );

  const bye = useRef(opts.onClose);
  bye.current = opts.onClose;

  const close = useCallback(() => {
    setAt(null);
    trigger.current = null;
    bye.current?.();
  }, []);

  const openAt = (x: number, y: number) => {
    if (opts.disabled) return;
    setAt({ x, y });
  };

  const open = (e: React.MouseEvent) => {
    // Une tête sans entrée n'est pas un menu vide : c'est un panneau qui ne
    // propose rien pour l'instant, et ce qu'il donne à lire vaut d'être lu. La
    // garde protégeait d'une boîte vide, pas de celle-là.
    if (opts.disabled || (options.length === 0 && !opts.head)) return;
    e.preventDefault();
    e.stopPropagation();

    // **Clicking the button again closes it.** Without this, the outside-click
    // close fires on `mousedown`, so *before* the button's `click`, which
    // reopens it straight away: the menu flickers and never closes. So we keep
    // the element that opened it, exclude it from the outside close, and let it
    // do the toggling.
    //
    // Only in anchored mode: a repeated right-click on the same thing must
    // **move** the menu, not close it.
    if (opts.anchor) {
      if (at) return close();
      trigger.current = e.currentTarget;
      return setAt({ rect: e.currentTarget.getBoundingClientRect() });
    }

    setAt({ x: e.clientX, y: e.clientY });
  };

  // Measured then realigned, before paint: otherwise you'd see the menu jump.
  useLayoutEffect(() => {
    if (!at || !menu.current) return;
    const el = menu.current;

    const place = () => {
      const M = 8;

      // Le plafond **avant la mesure** : il change la hauteur, et une hauteur
      // lue avant lui ferait basculer le menu vers le haut pour une taille
      // qu'il n'aura jamais. Quatre cents pixels au plus — au-delà, la liste
      // défile plutôt que d'occuper l'écran, comme les trois cent vingt de
      // large : un menu haut comme la fenêtre ne se lit plus comme un menu.
      el.style.maxHeight = `${Math.min(TALL, window.innerHeight - 2 * M)}px`;

      const r = el.getBoundingClientRect();
      let x: number;
      let y: number;

      if ("rect" in at) {
        const a = at.rect;
        const GAP = 4;
        // Below if it fits, above otherwise — and we compare the room actually
        // available on both sides rather than flip as soon as it overflows by a
        // pixel: near the bottom, above is sometimes worse.
        const below = window.innerHeight - a.bottom - GAP - M;
        const above = a.top - GAP - M;
        y =
          r.height <= below || below >= above
            ? a.bottom + GAP
            : a.top - r.height - GAP;

        // Left-aligned on the button, brought back into the frame if it overflows.
        x = Math.min(a.left, window.innerWidth - r.width - M);
        // At least as wide as what opens it: a choice narrower than its button
        // reads as a display error.
        el.style.minWidth = `${a.width}px`;
      } else {
        x = at.x;
        y = at.y;
        // We flip to the side opposite the cursor rather than stick to the edge:
        // that's what a native menu does, and it keeps the pointer at the corner.
        if (x + r.width > window.innerWidth - M) x = Math.max(M, x - r.width);
        if (y + r.height > window.innerHeight - M) y = Math.max(M, y - r.height);
      }

      // Positioned inline, not only by the stylesheet: rendered in a portal on
      // `body`, this menu must depend on no container — and above all must not be
      // clipped by a parent in `overflow: auto`.
      el.style.position = "fixed";
      el.style.left = `${Math.max(M, x)}px`;
      el.style.top = `${Math.max(M, y)}px`;
      el.style.visibility = "visible";
    };

    place();

    /**
     * Replacé quand le contenu change de taille, pas seulement à l'ouverture.
     *
     * Une liste qu'on filtre en tapant maigrit à chaque touche : ouverte vers
     * le haut — c'est le cas d'un champ en bas d'écran —, elle est ancrée par
     * son bord supérieur et se décolle du curseur d'autant qu'elle a rétréci.
     * Un observateur plutôt que la longueur des entrées : une entrée qui passe
     * sur deux lignes change la hauteur sans changer le compte.
     */
    const eye = new ResizeObserver(place);
    eye.observe(el);
    return () => eye.disconnect();
  }, [at]);

  useEffect(() => {
    if (!at) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      // The opening button isn't “the outside”: it's the one that toggles.
      // Without this exception it would close here then reopen on `click`, and
      // the menu would seem never to close.
      if (menu.current?.contains(t) || trigger.current?.contains(t)) return;
      close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        return;
      }

      /**
       * Les flèches et Entrée, **prises avant tout le monde**.
       *
       * En capture, et avec `preventDefault` : sans ça, la flèche déplace le
       * curseur dans le champ qui a ouvert le menu et Entrée y insère une
       * ligne — on choisirait dans la liste *et* on écrirait dans le texte.
       * Le menu est au premier plan, il prend le clavier tant qu'il y est.
       *
       * Enroulé aux deux bouts : une liste qui bute en haut oblige à compter
       * ses flèches, alors que la dernière entrée est à un cran de la
       * première.
       */
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (reachable.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const from = reachable.indexOf(hot);
        const next = (from + step + reachable.length) % reachable.length;
        setHot(reachable[from === -1 ? 0 : next]);
        return;
      }

      if (e.key === "Enter") {
        const chosen = options[hot];
        if (!chosen || chosen === "separator" || chosen.disabled) return;
        e.preventDefault();
        e.stopPropagation();
        close();
        chosen.onSelect();
      }
    };
    // Anything that moves the content under the menu makes it wrong: we close.
    // Sauf ce qui défile **dans** le menu : depuis qu'il a un plafond, une
    // liste longue défile chez elle, à la molette comme sous les flèches — et
    // le `scrollIntoView` qui suit la sélection se refermerait tout seul dès
    // la première touche.
    const rolled = (e: Event) => {
      if (menu.current?.contains(e.target as Node)) return;
      close();
    };
    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    document.addEventListener("scroll", rolled, true);
    return () => {
      document.removeEventListener("mousedown", away, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      document.removeEventListener("scroll", rolled, true);
    };
  }, [at, close, hot, options, reachable]);

  // Le premier atteignable à chaque ouverture, et à chaque fois que la liste
  // change sous le doigt : en tapant pour filtrer, la mise en avant doit
  // revenir en tête plutôt que rester sur un rang qui désigne autre chose.
  useEffect(() => {
    setHot(reachable[0] ?? 0);
  }, [at, options.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Suivre la sélection quand la liste déborde : naviguer à l'aveugle sous le
  // bord ne sert à rien.
  useEffect(() => {
    menu.current?.querySelector("[data-hot]")?.scrollIntoView({ block: "nearest" });
  }, [hot]);

  const portal =
    at &&
    createPortal(
      <div {...cn("Menu")} ref={menu} role="menu">
        {opts.head && <div {...cn("head")}>{opts.head}</div>}
        {options.map((o, i) =>
          o === "separator" ? (
            <div key={i} {...cn("separator")} />
          ) : (
            <button
              key={i}
              {...cn("item", { danger: o.danger, hot: i === hot })}
              data-hot={i === hot ? "" : undefined}
              disabled={o.disabled}
              // La souris reprend la main sur les flèches : deux entrées mises
              // en avant en même temps, l'une sous le curseur et l'autre non,
              // et on ne sait plus laquelle Entrée choisit.
              onMouseEnter={() => setHot(i)}
              onClick={() => {
                close();
                o.onSelect();
              }}
            >
              {o.icon && <span {...cn("icon")}>{o.icon}</span>}
              {/* Dans une balise à lui : c'est **lui** qui doit céder quand
                  l'entrée est trop longue, pas l'icône ni la coche. */}
              <span {...cn("label")}>{o.label}</span>
            </button>
          )
        )}
      </div>,
      document.body
    );

  return { open, openAt, portal };
}

/**
 * The house context menu, in its wrapper.
 *
 * We disabled the native menu everywhere: so it's up to us to replace it where
 * it makes sense, and nowhere else. The wrapper is `display: contents`, so
 * invisible to layout — but not to the DOM, hence the hook above for the rare
 * places where even that gets in the way.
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
