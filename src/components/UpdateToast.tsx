import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Download, X } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./UpdateToast.module.scss";

const cn = getClassName(styles);

/**
 * The update, offered in the bottom right.
 *
 * Three choices held here, and they go together:
 *
 *   - **we never restart on our own.** There may be an agent working and a
 *     half-written message; cutting that off to install a version would be
 *     exactly the kind of stolen attention we refuse;
 *   - **we only check once**, at startup. An application left open all day has
 *     no business interrupting to announce a version;
 *   - **a failure doesn't show.** No network, no manifest: it has nothing to do
 *     with what you're doing, and an error banner for that would be pure noise.
 */
export default function UpdateToast() {
  const t = useT();
  const [update, setUpdate] = useState<Update | null>(null);
  const [installing, setInstalling] = useState(false);
  // Progress arrives in bursts, several times a second: written straight into
  // the node, it doesn't replay the render on every byte.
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
      await update.download((e) => {
        if (e.event === "Started") total = e.data.contentLength ?? 0;
        else if (e.event === "Progress") {
          done += e.data.chunkLength;
          if (progress.current && total > 0) {
            progress.current.textContent = `${Math.round((done / total) * 100)} %`;
          }
        }
      });
      // Le service tient l'exécutable ouvert : il s'arrête avant qu'on le
      // remplace (`link_before_install`).
      await invoke("link_before_install").catch(() => {});
      await update.install();
      // On Windows the installer closes the application itself; this call covers
      // the cases where it doesn't.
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
            {t("about.install")}
          </button>
          <button
            {...cn("dismiss")}
            onClick={() => setUpdate(null)}
            aria-label={t("app.dismiss")}
          >
            <X size={12} strokeWidth={2} />
          </button>
        </>
      )}
    </div>
  );
}
