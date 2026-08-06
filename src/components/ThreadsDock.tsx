import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Thermometer } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Threads from "./Threads";
import styles from "./ThreadsDock.module.scss";

const cn = getClassName(styles);

/**
 * Les fils et leur température, **là où on travaille**.
 *
 * Le même panneau vit dans l'atelier, en colonne. Mais on ne va pas à l'atelier
 * pour écrire — on y va pour ranger — et une jauge qu'on ne croise jamais ne
 * sert à rien. Alors elle est aussi ici, à un geste, à côté des boutons qui
 * ouvrent et ferment des onglets.
 *
 * **Appelée, jamais posée.** Elle répond à une question qu'on se pose avant
 * d'écrire quelque part — *ce message va coûter combien, ici ?* — pas à une
 * surveillance continue. Un panneau permanent de plus dans une fenêtre qui est
 * déjà une conversation, c'est du bruit à côté du texte qu'on lit (§4).
 */
export default function ThreadsDock({ projectId }: { projectId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);

  // Échap referme, comme partout ailleurs : ce qui s'ouvre par un geste se
  // ferme par le geste qu'on connaît déjà.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);

  return (
    <>
      <button
        {...cn(":icon", "trigger", { on: open })}
        title={t("threads.trigger")}
        aria-label={t("threads.trigger")}
        onClick={() => setOpen((v) => !v)}
      >
        <Thermometer size={13} strokeWidth={1.75} />
      </button>

      {open &&
        createPortal(
          <>
            {/* Un clic à côté referme. Sans ça, le panneau reste ouvert
                derrière ce qu'on est allé faire, et il faut revenir. */}
            <div {...cn("catch")} onClick={() => setOpen(false)} aria-hidden />
            <aside {...cn("Dock")}>
              <Threads projectId={projectId} />
            </aside>
          </>,
          document.body
        )}
    </>
  );
}
