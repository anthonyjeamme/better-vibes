import { useEffect, useRef, useState } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Download, X } from "lucide-react";
import getClassName from "../lib/classname";
import styles from "./UpdateToast.module.scss";

const cn = getClassName(styles);

/**
 * La mise à jour, proposée en bas à droite.
 *
 * Trois choix tenus ici, et ils vont ensemble :
 *
 *   - **on ne redémarre jamais tout seul.** Il peut y avoir un agent en train
 *     de travailler et un message à moitié écrit ; couper pour installer une
 *     version serait exactement le genre d'attention volée qu'on refuse ;
 *   - **on ne vérifie qu'une fois**, au démarrage. Une application ouverte
 *     toute la journée n'a pas à interrompre pour annoncer une version ;
 *   - **un échec ne se voit pas.** Pas de réseau, pas de manifeste : ça n'a
 *     rien à voir avec ce qu'on est en train de faire, et un bandeau d'erreur
 *     pour ça serait du bruit pur.
 */
export default function UpdateToast() {
  const [update, setUpdate] = useState<Update | null>(null);
  const [installing, setInstalling] = useState(false);
  // Le progrès arrive par paquets, plusieurs fois par seconde : écrit
  // directement dans le nœud, il ne fait pas rejouer le rendu à chaque octet.
  const progress = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (import.meta.env.DEV) return;
    void check()
      .then((u) => u && setUpdate(u))
      .catch((e) => console.warn("[updater]", e));
  }, []);

  if (!update) return null;

  const install = async () => {
    setInstalling(true);
    try {
      let total = 0;
      let done = 0;
      await update.downloadAndInstall((e) => {
        if (e.event === "Started") total = e.data.contentLength ?? 0;
        else if (e.event === "Progress") {
          done += e.data.chunkLength;
          if (progress.current && total > 0) {
            progress.current.textContent = `${Math.round((done / total) * 100)} %`;
          }
        }
      });
      // Sous Windows l'installateur ferme l'application lui-même ; cet appel
      // couvre les cas où il ne le fait pas.
      await relaunch();
    } catch (e) {
      console.error("[updater]", e);
      setInstalling(false);
    }
  };

  return (
    <div {...cn("toast")}>
      <Download size={13} strokeWidth={1.75} {...cn("icon")} />
      <span {...cn("label")}>
        {installing ? (
          <>
            Installing… <span ref={progress} />
          </>
        ) : (
          <>Version {update.version} available</>
        )}
      </span>

      {!installing && (
        <>
          <button {...cn("install")} onClick={() => void install()}>
            Install and restart
          </button>
          <button
            {...cn("dismiss")}
            onClick={() => setUpdate(null)}
            aria-label="Dismiss"
          >
            <X size={12} strokeWidth={2} />
          </button>
        </>
      )}
    </div>
  );
}
