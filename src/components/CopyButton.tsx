import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./CopyButton.module.scss";

const cn = getClassName(styles);

/** Le temps de lire que c'est fait, et pas plus. */
const HELD = 1400;

/**
 * Emporter quelque chose, en un clic.
 *
 * **Un seul geste dans toute l'application**, et c'est la raison d'être de ce
 * fichier : le bouton du message et celui d'un bloc de code faisaient la même
 * chose — copier, dire que c'est fait, revenir — et l'écrire deux fois, c'est
 * garantir que le jour où l'un gagne un détail, l'autre ne l'aura pas.
 *
 * **Il ne se place pas lui-même.** Chaque hôte sait où il doit être : en bas à
 * droite d'un message, en haut à droite d'un bloc de code. Il reçoit donc sa
 * position par `className` et ne décide que de son allure et de sa réponse.
 *
 * **Et il dit quand c'est fait.** Une copie ne laisse aucune trace à l'écran ;
 * sans accusé on appuie une deuxième fois, et on finit par se demander si ça a
 * marché.
 */
export default function CopyButton({
  text,
  className,
  title,
}: {
  text: string;
  /** Où l'hôte veut qu'il soit. Rien ici ne le positionne. */
  className?: string;
  /** L'infobulle, quand « copier » tout court serait ambigu. */
  title?: string;
}) {
  const t = useT();
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!done) return;
    const id = setTimeout(() => setDone(false), HELD);
    return () => clearTimeout(id);
  }, [done]);

  return (
    <button
      {...cn("CopyButton", { done }).merge(className)}
      title={done ? t("common.copied") : (title ?? t("common.copy"))}
      aria-label={title ?? t("common.copy")}
      onClick={(e) => {
        // Un bloc de code peut être dans un `<details>`, un message dans une
        // ligne cliquable : copier n'est pas ouvrir.
        e.preventDefault();
        e.stopPropagation();
        void navigator.clipboard.writeText(text).then(() => setDone(true));
      }}
    >
      {done ? (
        <Check size={12} strokeWidth={2.5} />
      ) : (
        <Copy size={12} strokeWidth={1.75} />
      )}
    </button>
  );
}
