import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import getClassName from "../lib/classname";
import styles from "./Modal.module.scss";

const cn = getClassName(styles);

/**
 * Surface d'arbitrage.
 *
 * Un résultat asynchrone ne confisque jamais l'écran : il attend sous forme de
 * signal, et c'est l'humain qui décide d'ouvrir. Une fois ouverte, la modale
 * met en mono-tâche — c'est le moment où l'attention vaut quelque chose.
 */
export default function Modal({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
  fill = false,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  /** Pour les surfaces qui se lisent en colonnes plutôt qu'en pile. */
  wide?: boolean;
  /**
   * Hauteur figée, corps non défilant : c'est au contenu de gérer son propre
   * défilement. Déplier une section ne repousse alors plus rien.
   */
  fill?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);

  // `onClose` est presque toujours une fonction recréée à chaque rendu de
  // l'appelant. La mettre en dépendance d'un effet le rejouerait à chaque
  // frappe — et volerait le focus du champ. On passe par une référence.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  // Au montage seulement. On place le curseur dans le premier champ plutôt que
  // de dépendre de l'ordre d'exécution d'`autoFocus` : une modale qui s'ouvre
  // doit être prête à recevoir la frappe.
  useEffect(() => {
    const field = panel.current?.querySelector<HTMLElement>(
      "textarea, input:not([type='checkbox']), [data-autofocus]"
    );
    (field ?? panel.current)?.focus();
  }, []);

  return (
    <div {...cn("Backdrop")} onMouseDown={onClose}>
      <div
        {...cn("Modal", { wide, fill })}
        ref={panel}
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header {...cn("head")}>
          <div {...cn("titles")}>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button {...cn(":icon")} onClick={onClose} aria-label="Close">
            <X size={15} strokeWidth={1.75} />
          </button>
        </header>
        <div {...cn("body", { fill })}>{children}</div>
      </div>
    </div>
  );
}
