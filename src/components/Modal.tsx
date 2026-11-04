import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./Modal.module.scss";

const cn = getClassName(styles);

/**
 * An arbitration surface.
 *
 * An asynchronous result never confiscates the screen: it waits as a signal,
 * and the human decides to open it. Once open, the modal makes things
 * single-task — that's the moment attention is worth something.
 */
export default function Modal({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
  fill = false,
  inline = false,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  /** For surfaces that read in columns rather than in a stack. */
  wide?: boolean;
  /**
   * Fixed height, non-scrolling body: it's up to the content to handle its own
   * scrolling. Unfolding a section then pushes nothing around.
   */
  fill?: boolean;
  /**
   * **Posée dans la page, pas par-dessus.** Le même panneau, sans fond ni
   * Échap ni focus volé : il vit dans un onglet, qui reste monté caché quand
   * on en regarde un autre — un focus pris à l'ouverture irait à un écran
   * qu'on ne voit pas, et Échap fermerait un onglet qu'on n'a pas visé. La
   * croix disparaît aussi : l'onglet a la sienne.
   */
  inline?: boolean;
}) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);

  // `onClose` is almost always a function recreated on every render of the
  // caller. Making it a dependency of an effect would replay it on every
  // keystroke — and steal the field's focus. So we go through a ref.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (inline) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [inline]);

  // On mount only. We put the cursor in the first field rather than depend on
  // `autoFocus`'s execution order: a modal that opens must be ready to receive
  // typing.
  useEffect(() => {
    if (inline) return;
    const field = panel.current?.querySelector<HTMLElement>(
      "textarea, input:not([type='checkbox']), [data-autofocus]"
    );
    (field ?? panel.current)?.focus();
  }, []);

  const surface = (
    <div
      {...cn("Modal", { wide, fill, inline })}
      ref={panel}
      tabIndex={-1}
      onMouseDown={inline ? undefined : (e) => e.stopPropagation()}
    >
      <header {...cn("head")}>
        <div {...cn("titles")}>
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {!inline && (
          <button {...cn(":icon")} onClick={onClose} aria-label={t("common.close")}>
            <X size={15} strokeWidth={1.75} />
          </button>
        )}
      </header>
      <div {...cn("body", { fill })}>{children}</div>
    </div>
  );

  if (inline) return surface;
  return (
    <div {...cn("Backdrop")} onMouseDown={onClose}>
      {surface}
    </div>
  );
}
