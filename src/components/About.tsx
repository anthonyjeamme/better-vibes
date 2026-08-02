import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Check, Download, ExternalLink, X } from "lucide-react";
import Modal from "./Modal";
import getClassName from "../lib/classname";
import styles from "./About.module.scss";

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
}

/** Une version publiée, telle que la publication l'a écrite. */
interface Release {
  version: string;
  date: string;
  notes: string;
}

/**
 * Le fil des versions, servi à côté des installateurs.
 *
 * Il est **écrit par la publication**, jamais à la main : `release.ps1` exige
 * ses notes et les empile là. Un `CHANGELOG.md` tenu à la main pourrit dès que
 * plus personne n'est forcé de l'écrire ; celui-ci ne peut pas mentir sur ce
 * qui a été livré, puisqu'il est un sous-produit de la livraison.
 */
const HISTORY = "https://ultima.statushive.app/better-vibes/releases/history.json";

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
 * Ce qu'il faut savoir quand « ça marche pas ».
 *
 * Pas une boîte « À propos » : un **diagnostic**. Un logo et un numéro sont de
 * la cérémonie ; le besoin réel est apparu le jour où quelqu'un d'autre a
 * installé l'application — quand il dit que ça ne marche pas, on n'a aucun
 * moyen de savoir ce qu'il a.
 *
 * D'où les trois choses ici, et deux sont les causes connues d'échec au
 * premier lancement : la version que l'updater compare, l'état de la mise à
 * jour, et les deux prérequis. Sans ça, l'absence de Node se manifestait par
 * « lancement de l'agent impossible : program not found ».
 */
export default function About({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [history, setHistory] = useState<Release[] | null>(null);

  /** `null` = pas encore demandé. On ne vérifie qu'à la demande. */
  const [update, setUpdate] = useState<Update | null | "none">(null);
  const [looking, setLooking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void invoke<Info>("about").then(setInfo).catch(() => {});
    // Le fil des versions vient du réseau : absent, on n'affiche rien plutôt
    // que d'annoncer une panne qui n'en est pas une.
    void fetch(HISTORY)
      .then((r) => (r.ok ? r.json() : []))
      .then(setHistory)
      .catch(() => setHistory([]));
  }, []);

  /**
   * Vérifier **à la demande**, et dire le résultat dans les deux sens.
   *
   * L'application vérifie déjà une fois au démarrage, et se tait s'il n'y a
   * rien — donc « tu es à jour » et « ça a échoué » se ressemblaient
   * exactement. C'est ce silence-là qu'on lève ici.
   */
  const look = async () => {
    setLooking(true);
    setFailed(false);
    try {
      setUpdate((await check()) ?? "none");
    } catch {
      setFailed(true);
    } finally {
      setLooking(false);
    }
  };

  const install = async () => {
    if (!update || update === "none") return;
    setInstalling(true);
    try {
      await update.downloadAndInstall();
      await relaunch();
    } catch {
      setFailed(true);
      setInstalling(false);
    }
  };

  return (
    <Modal
      title="better-vibes"
      subtitle={info ? `Version ${info.version}` : "…"}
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
              {looking ? "Checking…" : "Check for updates"}
            </button>

            {update === "none" && <span {...cn("ok")}>You're up to date.</span>}

            {update && update !== "none" && (
              <>
                <span {...cn("news")}>Version {update.version} available</span>
                <button
                  {...cn(":btn", ":sm", ":primary")}
                  disabled={installing}
                  onClick={() => void install()}
                >
                  <Download size={13} strokeWidth={1.75} />
                  {installing ? "Installing…" : "Install and restart"}
                </button>
              </>
            )}

            {failed && (
              <span {...cn("bad")}>
                Could not reach the update server — try again later.
              </span>
            )}
          </div>
        </section>

        {/* Les deux causes connues d'échec au premier lancement. Elles sont
            ici parce que c'est la question qu'on pose en premier quand
            quelqu'un dit que ça ne marche pas. */}
        <section>
          <h3 {...cn("section")}>Requirements</h3>
          {info ? (
            <>
              <Line name="Claude Code" req={info.claude} />
              <Line name="Node" req={info.node} />
            </>
          ) : (
            <p {...cn("hint")}>Checking…</p>
          )}
        </section>

        {history !== null && history.length > 0 && (
          <section>
            <h3 {...cn("section")}>What changed</h3>
            {history.map((r) => (
              <div key={r.version} {...cn("release")}>
                <div {...cn("relHead")}>
                  <span {...cn("relVersion")}>{r.version}</span>
                  <span {...cn("relDate")}>{r.date.slice(0, 10)}</span>
                </div>
                <p {...cn("relNotes")}>{r.notes}</p>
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
          Source
        </button>
      </div>
    </Modal>
  );
}
