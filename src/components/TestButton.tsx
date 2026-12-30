import { useContext, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Globe, Loader } from "lucide-react";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import getClassName from "../lib/classname";
import { pageOf, readEmbed, type Embed, type NeedState } from "../lib/embed";
import { streamOf } from "../store/agentStream";
import { canStart, startNeed, stateOf } from "../store/embed";
import type { Identity } from "../store/identities";
import { ShotConversation } from "./Shot";
import styles from "./TestButton.module.scss";

const cn = getClassName(styles);

const EVERY_MS = 700;
/** Un premier démarrage compile parfois tout le site. */
const LIMIT_MS = 180_000;

/** Ce que l'agent lit quand le lien n'ouvre plus la bonne session. */
const redo = (page: Embed, gone: boolean) =>
  `Le lien « ${page.title || page.path} » (${page.url || page.path}) ne s'ouvre pas comme il faut : ${
    gone ? "son profil temporaire a été effacé" : "la page me demande de me connecter"
  }. Prépare un nouveau profil temporaire pour cette page, vérifie-la, et redonne-moi le lien.`;

/**
 * **Un clic, et on y est** : les serveurs arrêtés partent, le navigateur
 * intégré s'ouvre sur la page, dans le profil que l'agent a préparé (`profile`).
 *
 * L'agent écrit un bloc `tester`, de la même forme qu'une page vivante
 * (`Embed`). Pas la page dans le fil : un bouton, qui dit ce qu'il va faire.
 */
export default function TestButton({ source, projectId }: { source: string; projectId: string }) {
  const t = useT();
  const page = useMemo(() => readEmbed(source), [source]);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  /** Le lien ne mène plus à une session ouverte : pourquoi. */
  const [lost, setLost] = useState<"" | "gone" | "out" | "asked">("");
  const conversation = useContext(ShotConversation);

  if (typeof page === "string") {
    return (
      <div {...cn("TestButton")}>
        <p {...cn("error")}>{t(`embed.bad.${page}`)}</p>
      </div>
    );
  }

  const open = async () => {
    setError("");
    setLost("");
    try {
      // Avant de lancer les serveurs : un profil effacé se dit tout de suite.
      let profile = page.profile;
      if (profile) {
        const all = await invoke<Identity[]>("identity_list", { projectId });
        if (!all.some((i) => i.temp && i.id === profile)) return setLost("gone");
      }
      const states = await ready(page, projectId, (names) => setStep(t("tester.starting", { names })));
      const url = pageOf(page, states);
      if (!url) throw new Error(t("embed.noAddress", { name: states[0]?.name ?? "" }));
      setStep(page.account ? t("tester.signing", { name: page.account }) : t("tester.opening"));
      let identity = page.identity;
      // Un compte sans identité à lui : un profil temporaire, plutôt que de
      // remplacer la session de celui par défaut.
      if (page.account && !identity && !profile) {
        const who = await invoke<Identity>("identity_for_account", { projectId, account: page.account });
        if (who.temp) profile = who.id;
        else identity = who.name;
      }
      const how = await invoke<string | null>("browser_test", {
        url,
        title: page.title || url,
        projectId,
        account: page.account || null,
        identity: identity || null,
        profile: profile || null,
      });
      if (how === "out") setLost("out");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStep("");
    }
  };

  const ask = (gone: boolean) => {
    setLost("asked");
    void streamOf(conversation!)
      .prompt(redo(page, gone))
      .catch((e) => {
        setLost(gone ? "gone" : "out");
        setError(errorText(e));
      });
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
        {!step && page.profile && <span>{t("tester.prepared")}</span>}
        {!step && page.identity && !page.profile && <span>{t("tester.identity", { name: page.identity })}</span>}
        {!step && page.account && !page.identity && !page.profile && <span>{t("tester.as", { name: page.account })}</span>}
      </div>
      {lost && <p {...cn("lost")}>{t(`tester.${lost}`)}</p>}
      {(lost === "gone" || lost === "out") && conversation && (
        <button {...cn(":btn", ":sm")} onClick={() => ask(lost === "gone")}>
          {t("tester.redo")}
        </button>
      )}
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}
