import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Globe,
  KeyRound,
  Languages,
  Layers,
  Rocket,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { IDLE_DEFAULT, SIZES } from "../store/compact";
import Modal from "./Modal";
import styles from "./ProjectSettings.module.scss";

const cn = getClassName(styles);

/**
 * Les trois groupes, dans l'ordre où on les ouvre.
 *
 * Ce ne sont pas des catégories inventées pour ranger : ce sont les trois
 * choses dont on vient régler quelque chose — comment l'agent travaille, ce
 * que fait l'aperçu, ce qu'on livre. Le même découpage que les zones du
 * projet, et pour la même raison.
 */
const TABS = ["agent", "preview", "delivery"] as const;

/**
 * `like this` inside a translated sentence becomes a <code> element.
 *
 * The alternative was to cut the sentence into three strings around the markup,
 * which is exactly what a translator cannot reassemble: word order isn't the
 * same in every language. The sentence stays whole in the catalogue, and the
 * backticks travel with it.
 */
function code(sentence: string) {
  return sentence
    .split(/`([^`]+)`/)
    .map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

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
 * Un point d'interrogation, et l'explication derrière.
 *
 * Chaque réglage traînait son paragraphe, ouvert en permanence. Trois lignes
 * pour dire pourquoi un seuil vaut 300 000, c'est utile **une fois** — la
 * deuxième, c'est du bruit entre le nom du réglage et le bouton qu'on vient
 * cliquer. L'écran ne se lisait plus, il se traversait.
 *
 * Le texte ne disparaît pas pour autant : il est à un clic, au même endroit à
 * chaque fois. C'est le repli, pas la coupe — ce qu'on a écrit vaut toujours,
 * c'est sa présence permanente qui ne valait pas.
 */
function Help({ children }: { children: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  // Un clic ailleurs referme. Une bulle qu'il faut refermer là où on l'a
  // ouverte oblige à revenir en arrière ; celle-ci s'efface devant le geste
  // suivant, quel qu'il soit.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  return (
    <span {...cn("helpWrap")} ref={box}>
      <button
        {...cn("help", { on: open })}
        aria-label={t("common.help")}
        onClick={() => setOpen(!open)}
      >
        ?
      </button>
      {open && <span {...cn("bubble")}>{children}</span>}
    </span>
  );
}

/** Miroir de `deploys.rs` : une clé se montre par son nom, jamais par sa
 *  valeur. */
interface DeployKey {
  id: string;
  provider: string;
  /** Le nom donné à l'ajout — c'est lui qui distingue deux clés d'un même
   *  compte. */
  label: string;
  /** Le compte qu'elle ouvre, lu chez le fournisseur : la preuve qu'elle
   *  marche. */
  account: string;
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
  /** Le groupe montré. L'agent d'abord : c'est ce qu'on vient régler. */
  const [tab, setTab] = useState<(typeof TABS)[number]>("agent");

  /**
   * Les clés de déploiement. Leur **valeur** reste hors du dépôt — au coffre
   * du système, comme tout secret — mais la **liste** appartient au projet :
   * c'est lui qui dépend de tel compte, pas la machine. Elles ont été communes
   * au poste, et l'écran qui les proposait était déjà celui d'un projet : une
   * clé ajoutée ici apparaissait partout ailleurs.
   */
  const [keys, setKeys] = useState<DeployKey[]>([]);
  const [addingKey, setAddingKey] = useState(false);
  /** The chosen type. One provider today; the step exists for the next one. */
  const [keyType, setKeyType] = useState("vercel");
  /** Le nom donné à la clé. Vide : on prendra le compte qu'elle ouvre. */
  const [keyName, setKeyName] = useState("");
  /** Pour qu'Entrée, dans le champ du nom, mène à la clé plutôt que nulle
   *  part : le nom seul ne peut rien valider, et une touche qui ne fait rien
   *  se lit comme une panne. */
  const keyBox = useRef<HTMLInputElement>(null);
  const [keyValue, setKeyValue] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);

  useEffect(() => {
    void invoke<DeployKey[]>("deploy_keys_list", { projectId })
      .then(setKeys)
      .catch(() => {});
  }, [projectId]);

  const addDeployKey = async () => {
    if (!keyValue.trim() || keyBusy) return;
    setKeyBusy(true);
    setError(null);
    try {
      setKeys(
        await invoke<DeployKey[]>("deploy_key_add", {
          projectId,
          provider: keyType,
          label: keyName,
          token: keyValue,
        })
      );
      setKeyName("");
      setKeyValue("");
      setAddingKey(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setKeyBusy(false);
    }
  };

  const removeDeployKey = async (id: string) => {
    setKeys(
      await invoke<DeployKey[]>("deploy_key_remove", { projectId, id }).catch(
        () => keys
      )
    );
  };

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
      <div {...cn("Shell")}>
      {/* Une colonne de noms plutôt qu'un ruban de trois écrans de haut.
          Les groupes ne sont pas des catégories inventées : ils répondent à
          « de quoi je viens régler quelque chose ? » — l'agent, l'aperçu, ce
          qu'on livre — et c'est le même découpage que les zones du projet. */}
      <nav {...cn("nav")}>
        {TABS.map((x) => (
          <button
            key={x}
            {...cn("tab", { on: tab === x })}
            onClick={() => setTab(x)}
          >
            {t(`projectSettings.tab_${x}`)}
          </button>
        ))}
      </nav>

      <div {...cn("ProjectSettings")}>

        {tab === "agent" && (
          <>
        {/* Off by default: a conversation stays a conversation. We open tasks
            to the agent when we want them, not before. */}
        <section>
          <h3 {...cn("section")}>
            {t("tasks.title")}
            <Help>{t("projectSettings.tasksHint")}</Help>
          </h3>
          {/* Trois crans, et l'ordre est celui de l'engagement : parler, puis
              classer, puis lâcher un fil qui tourne sans toi. On compare à la
              valeur, pas à un booléen — le troisième cran ne se laissait pas
              distinguer du deuxième quand le test était `=== "on"`. */}
          <div {...cn("choices")}>
            {[
              { id: "", label: t("projectSettings.conversationsOnly") },
              { id: "on", label: t("projectSettings.agentTasks") },
              { id: "fork", label: t("projectSettings.agentForks") },
            ].map((o) => (
              <button
                key={o.id || "off"}
                {...cn("choice", { on: tasks === o.id })}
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
          <h3 {...cn("section")}>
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

        {/* A two-person project often has a single technical arbiter. Declaring
            one takes no right away from anyone: it's an instruction to the
            agent, not a permission — and it has no effect for the arbiter
            themselves. */}
        <section>
          <h3 {...cn("section")}>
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
          <h3 {...cn("section")}>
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
          <h3 {...cn("section")}>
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
          <h3 {...cn("section")}>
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
          <h3 {...cn("section")}>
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

        {tab === "delivery" && (
          <>
        <section>
          <h3 {...cn("section")}>
            <Rocket size={12} strokeWidth={1.75} />
            {t("deploys.title")}
            <Help>{t("projectSettings.deploysHint")}</Help>
          </h3>

          {keys.map((k) => (
            <div key={k.id} {...cn("stored")}>
              <Check size={13} strokeWidth={2.5} />
              <span {...cn("keyLabel")}>{k.label}</span>
              {/* Le compte derrière le nom, et seulement s'il en dit autre
                  chose : deux clés du même compte sont le cas courant, et le
                  répéter en gros ne distinguerait rien. */}
              {k.account && k.account !== k.label && (
                <span {...cn("keyWho")}>{k.account}</span>
              )}
              <span {...cn(":pill")}>{k.provider}</span>
              <button {...cn("clear")} onClick={() => void removeDeployKey(k.id)}>
                {t("common.remove")}
              </button>
            </div>
          ))}

          {!addingKey ? (
            <button {...cn(":btn", ":sm")} onClick={() => setAddingKey(true)}>
              {t("common.add")}
            </button>
          ) : (
            <>
              {/* The type first — one today, and the step is already the shape
                  the second one will land in. */}
              <div {...cn("choices", "keyTypes")}>
                {[{ id: "vercel", label: "Vercel" }].map((p) => (
                  <button
                    key={p.id}
                    {...cn("choice", { on: keyType === p.id })}
                    onClick={() => setKeyType(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              {/* Le nom avant la clé : c'est le champ qu'on remplit en pensant
                  à ce qu'on ajoute, et il n'est pas obligatoire — laissé vide,
                  le compte lu chez le fournisseur fera l'étiquette. */}
              <div {...cn("field")}>
                <input
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={t("projectSettings.deployKeyName")}
                  value={keyName}
                  onChange={(e) => setKeyName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    if (keyValue.trim()) void addDeployKey();
                    else keyBox.current?.focus();
                  }}
                />
              </div>
              <div {...cn("field")}>
                <input
                  ref={keyBox}
                  type="password"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={t("projectSettings.deployKey")}
                  value={keyValue}
                  onChange={(e) => setKeyValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && keyValue.trim()) void addDeployKey();
                  }}
                />
                <button
                  {...cn(":btn", ":sm", ":primary")}
                  disabled={!keyValue.trim() || keyBusy}
                  onClick={() => void addDeployKey()}
                >
                  {keyBusy ? "…" : t("common.done")}
                </button>
              </div>
            </>
          )}
        </section>
          </>
        )}
      </div>
      </div>
    </Modal>
  );
}
