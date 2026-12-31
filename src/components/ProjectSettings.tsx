import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Cookie,
  Globe,
  KeyRound,
  Languages,
  Layers,
  Rocket,
  ArrowUp,
  ListChecks,
  LockKeyhole,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { IDLE_DEFAULT, SIZES } from "../store/compact";
import Help, { code } from "./Help";
import Modal from "./Modal";
import DeployKeys from "./DeployKeys";
import Identities from "./Identities";
import SourceKeys from "./SourceKeys";
import Vault from "./Vault";
import { ASK, GRANT, PROVIDERS } from "./Trust";
import styles from "./ProjectSettings.module.scss";

const cn = getClassName(styles);

/**
 * Les deux groupes, dans l'ordre où on les ouvre.
 *
 * Ce ne sont pas des catégories inventées pour ranger : ce sont les choses
 * dont on vient régler quelque chose — comment l'agent travaille, ce que fait
 * l'aperçu. Le même découpage que les zones du projet, et pour la même raison.
 *
 * Le troisième, « ce qu'on livre », ne tient que les clés **réservées** à ce
 * projet. Les clés communes sont aux préférences, où elles sont attendues : une
 * clé de compte ouvre plusieurs dépôts. Mais un jeton qui n'ouvre que ce
 * projet n'a rien à faire dans les autres, et c'est ici qu'on le pose. Ce que
 * le projet livre — les cibles suivies — n'est toujours pas ici : ça se choisit
 * dans le panneau Déploiements, et ça se versionne avec le projet.
 */
const TABS = ["agent", "preview", "deploys"] as const;

/**
 * Un champ de texte qui prend la hauteur de ce qu'on y écrit.
 *
 * On remet la hauteur à `auto` avant de lire `scrollHeight` : sans ça, la
 * mesure est celle du champ déjà étiré, et le champ ne saurait que grandir —
 * une ligne effacée laisserait son vide derrière elle.
 *
 * Posé en `ref` autant qu'en `onChange` : la frappe fait grandir, le montage
 * donne sa taille à un champ qui arrive déjà rempli. La fonction est définie
 * ici, hors du composant, pour que React ne la voie pas changer à chaque rendu
 * et ne rejoue pas la `ref` pour rien.
 */
function grow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

/**
 * What has no place in the repository.
 *
 * §6 says work lives in versioned files. A secret is not work: versioning it
 * would mean publishing it. So it goes into the system vault, and **it never
 * comes back out** — this screen only knows whether there is one.
 */
export default function ProjectSettings({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [present, setPresent] = useState<boolean | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [lang, setLang] = useState("");
  /** Who settles structural decisions. Empty = nobody, it's all decided here. */
  const [arbiter, setArbiter] = useState("");
  /** The register for reports. The shape itself isn't configurable. */
  const [report, setReport] = useState("");
  /** Are tasks open to the agent? Off by default. */
  const [tasks, setTasks] = useState("");
  /** Minutes de silence avant qu'un fil se compacte. Vide = jamais. */
  const [idle, setIdle] = useState("");
  /** Taille au-delà de laquelle un fil se compacte. Vide = jamais. */
  const [size, setSize] = useState("");
  /** Ce que le résumé doit garder. Vide = on laisse le moteur décider. */
  const [notes, setNotes] = useState("");
  const [browser, setBrowser] = useState("internal");
  /** `off` : pas de relecture par une IA avant un push. Vide = on relit. */
  const [pushReview, setPushReview] = useState("");
  /** `auto` : le push de l'agent part sans fenêtre. Vide = on demande. */
  const [pushAsk, setPushAsk] = useState("");
  /** `off` : l'agent ne propose plus de plan à valider. Vide = il en propose. */
  const [plans, setPlans] = useState("");
  const [confirmations, setConfirmations] = useState("");
  /**
   * Ce que l'agent fait sans demander, **par fournisseur** : `grant` ou `ask`,
   * vide si personne n'a répondu. Dans les réglages du projet, chargé et écrit
   * à part du reste de cet écran (`trust_read` / `trust_set`). La question se
   * pose d'abord à l'ouverture du projet (`Trust`) ; ici, on en change d'avis,
   * fournisseur par fournisseur.
   */
  const [trust, setTrust] = useState<Record<string, string>>({});
  /** Le groupe montré. L'agent d'abord : c'est ce qu'on vient régler. */
  const [tab, setTab] = useState<(typeof TABS)[number]>("agent");

  useEffect(() => {
    void invoke<Record<string, string>>("trust_read", { projectId })
      .then(setTrust)
      .catch(() => {});
  }, [projectId]);

  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) => {
        setLang(s.voiceLanguage ?? "");
        setArbiter(s.arbiter ?? "");
        setReport(s.reportStyle ?? "");
        setTasks(s.tasks ?? "");
        setIdle(s.compactIdle ?? "");
        setSize(s.compactSize ?? "");
        setNotes(s.compactNotes ?? "");
        setBrowser(s.browser === "external" ? "external" : "internal");
        setPushReview(s.pushReview === "off" ? "off" : "");
        setPushAsk(s.pushAsk === "auto" ? "auto" : "");
        setPlans(s.plans === "off" ? "off" : "");
        setConfirmations(s.confirmations === "auto" ? "auto" : "");
      })
      .catch(() => {});
  }, [projectId]);

  const setSetting = (key: string, value: string) =>
    void invoke("settings_write", { projectId, key, value }).catch((e) =>
      setError(String(e))
    );

  /**
   * Y a-t-il une clé ? **On ne pose la question qu'au moment où elle compte.**
   *
   * Elle partait à l'ouverture du panneau. Sur macOS, ça fait surgir une
   * demande du trousseau — « better-vibes veut utiliser vos informations
   * confidentielles » — et le mot de passe de session avec. La raison est
   * bête : pour savoir *s'il existe* une clé, on lit sa **valeur**, et c'est
   * cette lecture-là que le système protège. Ouvrir des réglages ne devrait
   * jamais réclamer le trousseau de quelqu'un (§7 : rien ne se déclenche tout
   * seul).
   *
   * On la pose donc quand le curseur entre dans le champ. C'est le geste de
   * celui qui va poser ou remplacer une clé, et c'est exactement là que savoir
   * s'il y en a déjà une change quelque chose — la réponse arrive avant la
   * première frappe. Une fois posée, on ne la repose pas.
   *
   * Ce que ça ne règle pas : sur macOS l'autorisation est liée à la signature
   * de l'application, donc « Toujours autoriser » se défait à chaque version
   * tant qu'on ne signe pas avec une identité stable. Ça, c'est la publication,
   * pas ce fichier.
   */
  const asked = useRef(false);
  const check = () => {
    asked.current = true;
    void invoke<boolean>("secret_present", { projectId, name: "deepinfra" })
      .then(setPresent)
      .catch(() => setPresent(false));
  };

  // Un autre projet, un autre coffre : ce qu'on savait ne vaut plus, et la
  // question redevient à poser.
  useEffect(() => {
    asked.current = false;
    setPresent(null);
  }, [projectId]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await invoke("secret_set", {
        projectId,
        name: "deepinfra",
        value,
      });
      setValue("");
      check();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setError(null);
    try {
      await invoke("secret_clear", { projectId, name: "deepinfra" });
      check();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    // Pleine hauteur, fixée : changer de groupe ne redimensionne plus la
    // surface. Une modale qui se rétrécit sur le contenu du groupe montré fait
    // sauter tout ce qu'on regardait à chaque clic dans la colonne de gauche.
    <Modal wide fill title={t("projectSettings.title")} onClose={onClose}>
      <div {...cn(":settings")}>
      {/* Une colonne de noms plutôt qu'un ruban de trois écrans de haut.
          Les groupes ne sont pas des catégories inventées : ils répondent à
          « de quoi je viens régler quelque chose ? » — l'agent, l'aperçu — et
          c'est le même découpage que les zones du projet. */}
      <nav {...cn(":settings-nav")}>
        {TABS.map((x) => (
          <button
            key={x}
            {...cn(":settings-tab", { on: tab === x })}
            onClick={() => setTab(x)}
          >
            {t(`projectSettings.tab_${x}`)}
          </button>
        ))}
      </nav>

      <div {...cn(":settings-body")}>

        {tab === "agent" && (
          <>
        {/* En premier, parce que ça cadre tout le reste : avant de savoir si
            l'agent classe les tâches, on veut savoir s'il s'arrête pour
            demander. La réponse a déjà été prise une fois, à l'ouverture du
            projet ; on est ici pour la reprendre. */}
        <section>
          <h3 {...cn(":settings-section")}>
            <ShieldCheck size={12} strokeWidth={1.75} />
            {t("trust.setting")}
            <Help>{code(t("trust.settingHint"))}</Help>
          </h3>
          {PROVIDERS.map((p) => (
            <div key={p.id}>
              <p {...cn("label")}>{p.label}</p>
              <div {...cn("choices")}>
                {[
                  { id: ASK, label: t("trust.keepAsking") },
                  { id: GRANT, label: t("trust.grant") },
                ].map((o) => (
                  <button
                    key={o.id}
                    {...cn("choice", { on: trust[p.id] === o.id })}
                    onClick={() => {
                      const was = trust;
                      setTrust({ ...trust, [p.id]: o.id });
                      void invoke<Record<string, string>>("trust_set", {
                        projectId,
                        provider: p.id,
                        value: o.id,
                      })
                        .then(setTrust)
                        .catch((e) => {
                          // Rien n'a été écrit : le cran revient où il était.
                          setTrust(was);
                          setError(String(e));
                        });
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </section>

        <SourceKeys projectId={projectId} />

        {/* Off by default: a conversation stays a conversation. We open tasks
            to the agent when we want them, not before. */}
        <section>
          <h3 {...cn(":settings-section")}>
            {t("tasks.title")}
            <Help>{t("projectSettings.tasksHint")}</Help>
          </h3>
          {/* Deux crans : parler, ou confier du travail.
              **Il y en avait trois**, le dernier ouvrant en plus les
              conversations parallèles. Pour choisir entre les deux derniers il
              fallait savoir en quoi une tâche et un fil parallèle diffèrent —
              rien à l'écran ne le disait, et l'outil concerné a servi quatre
              fois en quatre mois. Un cran qu'on ne peut trancher qu'en lisant
              le code n'est pas un choix, c'est une hésitation offerte.
              L'ancienne valeur `fork` reste lue : elle vaut le second cran. */}
          <div {...cn("choices")}>
            {[
              { id: "", label: t("projectSettings.conversationsOnly") },
              { id: "on", label: t("projectSettings.agentTasks") },
            ].map((o) => (
              <button
                key={o.id || "off"}
                {...cn("choice", {
                  on: (tasks === "fork" ? "on" : tasks) === o.id,
                })}
                onClick={() => {
                  setTasks(o.id);
                  setSetting("tasks", o.id);
                }}
              >
                {o.label}
              </button>
            ))}
          </div>
        </section>

        {/* Éteint par défaut : compacter oublie, et on ne décide pas d'oublier
            à la place de quelqu'un. Le réglage est ici plutôt que dans les
            préférences de la machine parce qu'il dépend du projet — un dépôt où
            les fils vivent une heure n'a pas le même besoin qu'un autre. */}
        <section>
          <h3 {...cn(":settings-section")}>
            <Layers size={12} strokeWidth={1.75} />
            {t("projectSettings.compact")}
          </h3>
          {/* Trois réglages sous un seul titre — la seule section de l'écran
              dans ce cas. Le cadre dit la filiation : aucun des trois ne se
              comprend sans le titre au-dessus. */}
          <div {...cn("group")}>
            {/* La taille d'abord : c'est elle qui pèse, l'inactivité vient
                après. Le coût d'un fil monte comme le carré de sa longueur, et
                la compaction du moteur n'arrive qu'au plafond du million —
                quand elle se déclenche, le trajet est déjà payé. */}
            <div {...cn("setting")}>
              <p {...cn("label")}>
                {t("projectSettings.compactSize")}
                <Help>{t("projectSettings.compactSizeHint")}</Help>
              </p>
              <div {...cn("choices")}>
                {[
                  { id: "", label: t("projectSettings.compactOff") },
                  ...SIZES.map((n) => ({
                    id: String(n),
                    label: t("projectSettings.compactAt", {
                      n: n.toLocaleString(locale()),
                    }),
                  })),
                ].map((o) => (
                  <button
                    key={o.id || "off"}
                    {...cn("choice", { on: (size || "") === o.id })}
                    onClick={() => {
                      setSize(o.id);
                      setSetting("compactSize", o.id);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>

            <div {...cn("setting")}>
              <p {...cn("label")}>
                {t("projectSettings.compactIdle")}
                <Help>{t("projectSettings.compactHint")}</Help>
              </p>
              <div {...cn("choices")}>
                {[
                  { id: "", label: t("projectSettings.compactOff") },
                  { id: String(IDLE_DEFAULT), label: t("projectSettings.compactOn", { n: IDLE_DEFAULT }) },
                ].map((o) => (
                  <button
                    key={o.id || "off"}
                    {...cn("choice", { on: (idle || "") === o.id })}
                    onClick={() => {
                      setIdle(o.id);
                      setSetting("compactIdle", o.id);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>

            {(!!idle || !!size) && (
              <div {...cn("setting")}>
                <p {...cn("label")}>
                  {t("projectSettings.compactNotes")}
                  <Help>{t("projectSettings.compactNotesHint")}</Help>
                </p>
                <div {...cn("field")}>
                  <textarea
                    ref={grow}
                    spellCheck={false}
                    placeholder={t("projectSettings.compactNotesPlaceholder")}
                    value={notes}
                    onChange={(e) => {
                      setNotes(e.target.value);
                      grow(e.target);
                    }}
                    onBlur={() => setSetting("compactNotes", notes.trim())}
                  />
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Les plans, à côté du push : les deux disent combien l'agent
            attend l'humain avant d'avancer. Par défaut, il propose et attend. */}
        <section>
          <h3 {...cn(":settings-section")}>
            <ListChecks size={12} strokeWidth={1.75} />
            {t("projectSettings.plans")}
          </h3>
          <div {...cn("group")}>
            <div {...cn("setting")}>
              <p {...cn("label")}>
                {t("projectSettings.plansLabel")}
                <Help>{t("projectSettings.plansHint")}</Help>
              </p>
              <div {...cn("choices")}>
                {[
                  { id: "", label: t("projectSettings.plansOn") },
                  { id: "off", label: t("projectSettings.plansOff") },
                ].map((o) => (
                  <button
                    key={o.id || "on"}
                    {...cn("choice", { on: plans === o.id })}
                    onClick={() => {
                      setPlans(o.id);
                      setSetting("plans", o.id);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            {/* Les « tu confirmes ? » des outils MCP : sans réponse, le tour
                attend un humain absent. Lu côté Rust (`agentIpc.rs`, elicitation). */}
            <div {...cn("setting")}>
              <p {...cn("label")}>
                {t("projectSettings.confirmations")}
                <Help>{t("projectSettings.confirmationsHint")}</Help>
              </p>
              <div {...cn("choices")}>
                {[
                  { id: "", label: t("projectSettings.confirmationsAsk") },
                  { id: "auto", label: t("projectSettings.confirmationsAuto") },
                ].map((o) => (
                  <button
                    key={o.id || "ask"}
                    {...cn("choice", { on: confirmations === o.id })}
                    onClick={() => {
                      setConfirmations(o.id);
                      setSetting("confirmations", o.id);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Deux réglages sous un titre, comme le compactage : aucun ne se
            comprend sans « push » au-dessus. Par défaut, le comportement
            d'origine — on relit, et on demande. */}
        <section>
          <h3 {...cn(":settings-section")}>
            <ArrowUp size={12} strokeWidth={1.75} />
            {t("projectSettings.push")}
          </h3>
          <div {...cn("group")}>
            <div {...cn("setting")}>
              <p {...cn("label")}>
                {t("projectSettings.pushReview")}
                <Help>{t("projectSettings.pushReviewHint")}</Help>
              </p>
              <div {...cn("choices")}>
                {[
                  { id: "", label: t("projectSettings.pushReviewOn") },
                  { id: "off", label: t("projectSettings.pushReviewOff") },
                ].map((o) => (
                  <button
                    key={o.id || "on"}
                    {...cn("choice", { on: pushReview === o.id })}
                    onClick={() => {
                      setPushReview(o.id);
                      setSetting("pushReview", o.id);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            <div {...cn("setting")}>
              <p {...cn("label")}>
                {t("projectSettings.pushAsk")}
                <Help>{t("projectSettings.pushAskHint")}</Help>
              </p>
              <div {...cn("choices")}>
                {[
                  { id: "", label: t("projectSettings.pushAskAsk") },
                  { id: "auto", label: t("projectSettings.pushAskAuto") },
                ].map((o) => (
                  <button
                    key={o.id || "ask"}
                    {...cn("choice", { on: pushAsk === o.id })}
                    onClick={() => {
                      setPushAsk(o.id);
                      setSetting("pushAsk", o.id);
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* A two-person project often has a single technical arbiter. Declaring
            one takes no right away from anyone: it's an instruction to the
            agent, not a permission — and it has no effect for the arbiter
            themselves. */}
        <section>
          <h3 {...cn(":settings-section")}>
            {t("projectSettings.arbiter")}
            <Help>{t("projectSettings.arbiterHint")}</Help>
          </h3>
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder={t("projectSettings.nobody")}
              maxLength={60}
              value={arbiter}
              onChange={(e) => setArbiter(e.target.value)}
              onBlur={() => setSetting("arbiter", arbiter.trim())}
            />
          </div>
        </section>

        {/* The **shape** of a report isn't configurable — the screen has one
            component per field, and a configurable structure is a structure
            nothing can be built on. The register, on the other hand, has no
            reason to be the same everywhere. */}
        <section>
          <h3 {...cn(":settings-section")}>
            {t("projectSettings.report")}
            <Help>{t("projectSettings.reportHint")}</Help>
          </h3>
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder={t("projectSettings.reportDefault")}
              maxLength={400}
              value={report}
              onChange={(e) => setReport(e.target.value)}
              onBlur={() => setSetting("reportStyle", report.trim())}
            />
          </div>
        </section>
          </>
        )}

        {tab === "preview" && (
          <>
        <section>
          <h3 {...cn(":settings-section")}>
            <Globe size={12} strokeWidth={1.75} />
            {t("projectSettings.opening")}
            <Help>{t("projectSettings.openingHint")}</Help>
          </h3>
          <div {...cn("choices")}>
            {[
              { id: "internal", label: t("projectSettings.internal") },
              { id: "external", label: t("projectSettings.external") },
            ].map((o) => (
              <button
                key={o.id}
                {...cn("choice", { on: browser === o.id })}
                onClick={() => {
                  setBrowser(o.id);
                  setSetting("browser", o.id);
                }}
              >
                {o.label}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3 {...cn(":settings-section")}>
            <LockKeyhole size={12} strokeWidth={1.75} />
            {t("vault.title")}
            <Help>{t("vault.hint")}</Help>
          </h3>
          <Vault projectId={projectId} />
        </section>

        <section>
          <h3 {...cn(":settings-section")}>
            <Cookie size={12} strokeWidth={1.75} />
            {t("identity.title")}
            <Help>{t("identity.hint")}</Help>
          </h3>
          <Identities projectId={projectId} />
        </section>

        <section>
          <h3 {...cn(":settings-section")}>
            <Languages size={12} strokeWidth={1.75} />
            {t("projectSettings.spoken")}
            <Help>{code(t("projectSettings.spokenHint"))}</Help>
          </h3>
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder={t("projectSettings.autoDetect")}
              maxLength={5}
              value={lang}
              onChange={(e) => setLang(e.target.value)}
              onBlur={() => setSetting("voiceLanguage", lang.trim().toLowerCase())}
            />
          </div>
        </section>

        <section>
          <h3 {...cn(":settings-section")}>
            <KeyRound size={12} strokeWidth={1.75} />
            DeepInfra
            <Help>{t("projectSettings.deepinfraHint")}</Help>
          </h3>

          {present && (
            <div {...cn("stored")}>
              <Check size={13} strokeWidth={2.5} />
              {t("projectSettings.keyStored")}
              <button {...cn("clear")} onClick={() => void clear()}>
                {t("projectSettings.removeKey")}
              </button>
            </div>
          )}

          <div {...cn("field")}>
            <input
              type="password"
              spellCheck={false}
              autoComplete="off"
              placeholder={t(present ? "projectSettings.replaceKey" : "projectSettings.apiKey")}
              value={value}
              // Le seul endroit qui interroge le coffre : voir `check`.
              onFocus={() => {
                if (!asked.current) check();
              }}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && value.trim()) void save();
              }}
            />
            <button
              {...cn(":btn", ":sm", ":primary")}
              disabled={!value.trim() || saving}
              onClick={() => void save()}
            >
              {saving ? "…" : "Save"}
            </button>
          </div>

          {error && (
            <div {...cn("error")}>
              <TriangleAlert size={13} strokeWidth={1.75} />
              <span>{error}</span>
            </div>
          )}
        </section>
          </>
        )}

        {tab === "deploys" && (
          <section>
            <h3 {...cn(":settings-section")}>
              <Rocket size={12} strokeWidth={1.75} />
              {t("deploys.title")}
              <Help>{t("projectSettings.deployKeysHint")}</Help>
            </h3>
            <DeployKeys projectId={projectId} />
          </section>
        )}

      </div>
      </div>
    </Modal>
  );
}
