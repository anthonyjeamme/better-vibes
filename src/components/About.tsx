import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Check, Download, ExternalLink, X } from "lucide-react";
import Modal from "./Modal";
import getClassName from "../lib/classname";
import styles from "./About.module.scss";
import { useT } from "../i18n";

const cn = getClassName(styles);

interface Requirement {
  ok: boolean;
  detail: string;
  fix: string;
}

interface Info {
  version: string;
  claude: Requirement;
  node: Requirement;
  /** Le compte connecté. **Absent quand on ne sait pas** — voir
   *  `plan::account` : sur un Mac, l'affirmer demanderait le trousseau. */
  account: Requirement | null;
}

/** A released version, as the release wrote it. */
interface Release {
  version: string;
  date: string;
  notes: string;
}

/**
 * The thread of versions, served next to the installers.
 *
 * It is **written by the release**, never by hand: `release.ps1` demands its
 * notes and stacks them there. A hand-kept `CHANGELOG.md` rots as soon as
 * nobody is forced to write it; this one can't lie about what was shipped,
 * since it is a by-product of shipping.
 */
const HISTORY = "https://dl.bettervibes.app/releases/history.json";

function Line({ name, req }: { name: string; req: Requirement }) {
  return (
    <div {...cn("req", { bad: !req.ok })}>
      <span {...cn("mark")}>
        {req.ok ? (
          <Check size={12} strokeWidth={2.5} />
        ) : (
          <X size={12} strokeWidth={2.5} />
        )}
      </span>
      <span {...cn("reqName")}>{name}</span>
      <span {...cn("reqDetail")} title={req.detail}>
        {req.detail}
      </span>
      {!req.ok && <p {...cn("fix")}>{req.fix}</p>}
    </div>
  );
}

/**
 * What you need to know when “it doesn't work”.
 *
 * Not an “about” box: a **diagnostic**. A logo and a number are ceremony; the
 * real need appeared the day someone else installed the application — when
 * they say it doesn't work, we have no way of knowing what they have.
 *
 * Hence the three things here, two of which are the known first-launch
 * failures: the version the updater compares, the update state, and the two
 * prerequisites. Without them, a missing Node showed up as “cannot start the
 * agent: program not found”.
 */
export default function About({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [info, setInfo] = useState<Info | null>(null);
  const [history, setHistory] = useState<Release[] | null>(null);

  /** `null` = not asked for yet. We only check on demand. */
  const [update, setUpdate] = useState<Update | null | "none">(null);
  const [looking, setLooking] = useState(false);
  const [installing, setInstalling] = useState(false);
  /**
   * Why the check failed, when it did.
   *
   * Two very different answers used to read as one. `unreachable` was shown for
   * anything that threw — including “this platform isn't published”, which is
   * neither a network problem nor something waiting a while will fix. On a Mac
   * built from source it is in fact the **normal** answer: releases are built
   * on Windows, and the manifest only carries `windows-x86_64`. Telling that
   * person to try again later is the kind of lie this panel exists to avoid.
   */
  const [failed, setFailed] = useState<null | "unreachable" | "noBuild">(null);

  useEffect(() => {
    void invoke<Info>("about").then(setInfo).catch(() => {});
    // The thread of versions comes from the network: absent, we show nothing
    // rather than announce a failure that isn't one.
    void fetch(HISTORY)
      .then((r) => (r.ok ? r.json() : []))
      .then(setHistory)
      .catch(() => setHistory([]));
  }, []);

  /**
   * Checking **on demand**, and saying the result both ways.
   *
   * The application already checks once at startup, and stays quiet if there's
   * nothing — so “you're up to date” and “it failed” looked exactly the same.
   * It's that silence we lift here.
   */
  const look = async () => {
    setLooking(true);
    setFailed(null);
    try {
      setUpdate((await check()) ?? "none");
    } catch (e) {
      // The plugin names the target it looked for — `darwin-aarch64` — and
      // that string is the whole difference between “the network is down” and
      // “nobody publishes for your machine”.
      setFailed(/platforms/.test(String(e)) ? "noBuild" : "unreachable");
    } finally {
      setLooking(false);
    }
  };

  const install = async () => {
    if (!update || update === "none") return;
    setInstalling(true);
    try {
      await update.download();
      // Le service tient l'exécutable ouvert : il s'arrête avant qu'on le
      // remplace (`link_before_install`).
      await invoke("link_before_install").catch(() => {});
      await update.install();
      await relaunch();
    } catch {
      setFailed("unreachable");
      setInstalling(false);
    }
  };

  return (
    <Modal
      title="better-vibes"
      subtitle={info ? t("about.version", { v: info.version }) : "…"}
      onClose={onClose}
    >
      <div {...cn("About")}>
        <section>
          <div {...cn("row")}>
            <button
              {...cn(":btn", ":sm")}
              disabled={looking || installing}
              onClick={() => void look()}
            >
              {t(looking ? "about.checking" : "about.check")}
            </button>

            {update === "none" && <span {...cn("ok")}>{t("about.upToDate")}</span>}

            {update && update !== "none" && (
              <>
                <span {...cn("news")}>
                  {t("about.available", { v: update.version })}
                </span>
                <button
                  {...cn(":btn", ":sm", ":primary")}
                  disabled={installing}
                  onClick={() => void install()}
                >
                  <Download size={13} strokeWidth={1.75} />
                  {t(installing ? "about.installing" : "about.install")}
                </button>
              </>
            )}

            {failed && (
              <span {...cn("bad")}>{t(`about.${failed}`)}</span>
            )}
          </div>
        </section>

        {/* The two known first-launch failures. They're here because it's the
            first question you ask when someone says it doesn't work. */}
        <section>
          <h3 {...cn("section")}>{t("about.requirements")}</h3>
          {info ? (
            <>
              <Line name="Claude Code" req={info.claude} />
              <Line name="Node" req={info.node} />
              {info.account && (
                <Line name={t("about.account")} req={info.account} />
              )}
            </>
          ) : (
            <p {...cn("hint")}>{t("about.checking")}</p>
          )}
        </section>

        {history !== null && history.length > 0 && (
          <section>
            <h3 {...cn("section")}>{t("about.whatChanged")}</h3>
            {history.map((r) => (
              <div key={r.version} {...cn("release")}>
                <div {...cn("relHead")}>
                  <span {...cn("relVersion")}>{r.version}</span>
                  <span {...cn("relDate")}>{r.date.slice(0, 10)}</span>
                </div>
                <p {...cn("relNotes")}>{r.notes?.trim() || t("about.noNotes")}</p>
              </div>
            ))}
          </section>
        )}

        <button
          {...cn("link")}
          onClick={() =>
            void invoke("open_external", {
              url: "https://github.com/anthonyjeamme/better-vibes",
            })
          }
        >
          <ExternalLink size={12} strokeWidth={1.75} />
          {t("about.source")}
        </button>
      </div>
    </Modal>
  );
}
