import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Globe, Loader } from "lucide-react";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import getClassName from "../lib/classname";
import { pageOf, readEmbed, type Embed, type NeedState } from "../lib/embed";
import { canStart, startNeed, stateOf } from "../store/embed";
import styles from "./TestButton.module.scss";

const cn = getClassName(styles);

const EVERY_MS = 700;
/** Un premier démarrage compile parfois tout le site. */
const LIMIT_MS = 180_000;

/**
 * **Un clic, et on y est** : les serveurs arrêtés partent, le navigateur
 * intégré s'ouvre sur la page, connecté avec le compte du coffre si besoin.
 *
 * L'agent écrit un bloc `tester`, de la même forme qu'une page vivante
 * (`Embed`). Pas la page dans le fil : un bouton, qui dit ce qu'il va faire.
 */
export default function TestButton({ source, projectId }: { source: string; projectId: string }) {
  const t = useT();
  const page = useMemo(() => readEmbed(source), [source]);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");

  if (typeof page === "string") {
    return (
      <div {...cn("TestButton")}>
        <p {...cn("error")}>{t(`embed.bad.${page}`)}</p>
      </div>
    );
  }

  const open = async () => {
    setError("");
    try {
      const states = await ready(page, projectId, (names) => setStep(t("tester.starting", { names })));
      const url = pageOf(page, states);
      if (!url) throw new Error(t("embed.noAddress", { name: states[0]?.name ?? "" }));
      setStep(page.account ? t("tester.signing", { name: page.account }) : t("tester.opening"));
      await invoke("browser_test", { url, title: page.title || url, projectId, account: page.account || null, identity: page.identity || null });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStep("");
    }
  };

  /** Le serveur ne répond pas, ou échoue : on dit lequel, avec ses dernières lignes. */
  async function ready(e: Embed, project: string, say: (names: string) => void): Promise<NeedState[]> {
    if (!e.needs.length) return [];
    let states = await stateOf(project, e.needs);
    const off = states.map((s, i) => ({ s, need: e.needs[i] })).filter(({ s }) => s.state === "down" || s.state === "missing");
    for (const { s, need } of off) {
      const name = s.name || `localhost:${need.port}`;
      if (s.state === "missing") throw new Error(`${name} ${t(need.process ? "embed.noServer" : "embed.undeclared")}`);
      if (!canStart(need)) throw new Error(`${name} ${t("embed.down")}`);
    }
    if (off.length) say(off.map(({ s }) => s.name).join(", "));
    for (const { need } of off) await startNeed(project, need);

    const end = Date.now() + LIMIT_MS;
    const since = Date.now();
    for (;;) {
      states = await stateOf(project, e.needs);
      const late = states.filter((s) => s.state !== "ready");
      if (!late.length) return states;
      say(late.map((s) => s.name).join(", "));
      // Juste après le lancement, l'état est encore celui d'avant.
      const dead = late.find((s) => s.state === "down");
      if (dead && Date.now() - since > 4000) {
        const why = dead.code ? t("embed.failed", { code: String(dead.code) }) : t("embed.down");
        throw new Error([`${dead.name} ${why}`, ...dead.tail].join("\n"));
      }
      if (Date.now() > end) throw new Error(t("tester.late", { names: late.map((s) => s.name).join(", ") }));
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  }

  return (
    <div {...cn("TestButton")}>
      {page.title && <b>{page.title}</b>}
      <div {...cn("row")}>
        <button {...cn(":btn", ":primary")} disabled={!!step} onClick={() => void open()}>
          {step ? <Loader size={14} strokeWidth={2} {...cn("spin")} /> : <Globe size={14} strokeWidth={2} />}
          {step || t("tester.open")}
        </button>
        {!step && page.identity && <span>{t("tester.identity", { name: page.identity })}</span>}
        {!step && page.account && !page.identity && <span>{t("tester.as", { name: page.account })}</span>}
      </div>
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}
