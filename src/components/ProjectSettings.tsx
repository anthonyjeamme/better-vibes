import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Globe,
  KeyRound,
  Languages,
  TriangleAlert,
} from "lucide-react";
import getClassName from "../lib/classname";
import Modal from "./Modal";
import styles from "./ProjectSettings.module.scss";

const cn = getClassName(styles);

/**
 * Ce qui n'a pas sa place dans le dépôt.
 *
 * Le §6 dit que le travail vit dans des fichiers versionnés. Un secret n'est
 * pas du travail : le versionner reviendrait à le publier. Il va donc dans le
 * coffre du système, et **il n'en ressort jamais** — cet écran sait seulement
 * s'il y en a un.
 */
export default function ProjectSettings({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const [present, setPresent] = useState<boolean | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [lang, setLang] = useState("");
  /** Qui tranche les décisions structurelles. Vide = personne, tout se décide ici. */
  const [arbiter, setArbiter] = useState("");
  /** Le registre des comptes rendus. La forme, elle, ne se regle pas. */
  const [report, setReport] = useState("");
  /** Les taches sont-elles ouvertes a l agent ? Eteint par defaut. */
  const [tasks, setTasks] = useState("");
  const [browser, setBrowser] = useState("internal");

  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) => {
        setLang(s.voiceLanguage ?? "");
        setArbiter(s.arbiter ?? "");
        setReport(s.reportStyle ?? "");
        setTasks(s.tasks ?? "");
        setBrowser(s.browser === "external" ? "external" : "internal");
      })
      .catch(() => {});
  }, [projectId]);

  const setSetting = (key: string, value: string) =>
    void invoke("settings_write", { projectId, key, value }).catch((e) =>
      setError(String(e))
    );

  const check = () =>
    void invoke<boolean>("secret_present", { projectId, name: "deepinfra" })
      .then(setPresent)
      .catch(() => setPresent(false));

  useEffect(check, [projectId]);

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
    <Modal
      title="Project settings"
      subtitle="What can't live in the repository."
      onClose={onClose}
    >
      <div {...cn("ProjectSettings")}>
        <section>
          <h3 {...cn("section")}>
            <KeyRound size={12} strokeWidth={1.75} />
            DeepInfra
          </h3>
          <p {...cn("hint")}>
            Sert à transcrire les notes vocales prises dans l'aperçu. La clé va
            dans le coffre du système, jamais dans un fichier du projet — et
            elle n'est plus jamais relue par l'interface.
          </p>

          {present && (
            <div {...cn("stored")}>
              <Check size={13} strokeWidth={2.5} />
              A key is stored for this project.
              <button {...cn("clear")} onClick={() => void clear()}>
                retirer
              </button>
            </div>
          )}

          <div {...cn("field")}>
            <input
              type="password"
              spellCheck={false}
              autoComplete="off"
              placeholder={present ? "replace the key…" : "DeepInfra API key"}
              value={value}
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
              {saving ? "…" : "Enregistrer"}
            </button>
          </div>

          {error && (
            <div {...cn("error")}>
              <TriangleAlert size={13} strokeWidth={1.75} />
              <span>{error}</span>
            </div>
          )}
        </section>

        <section>
          <h3 {...cn("section")}>
            <Globe size={12} strokeWidth={1.75} />
            Opening a service
          </h3>
          <p {...cn("hint")}>
            Ce que fait un double-clic sur un service. L'aperçu interne permet
            d'annoter la page à la voix ; le navigateur du système garde tes
            extensions, tes sessions et tes outils de développement.
          </p>
          <div {...cn("choices")}>
            {[
              { id: "internal", label: "Built-in preview" },
              { id: "external", label: "System browser" },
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
            Spoken language
          </h3>
          <p {...cn("hint")}>
            Two-letter code — <code>fr</code>, <code>en</code>,{" "}
            <code>pt</code>… Laisser vide pour laisser détecter. La fixer évite
            que la reconnaissance bascule au milieu d'une phrase truffée de
            termes techniques anglais, ce qui arrive quelle que soit la langue
            qu'on parle.
          </p>
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder="auto-detect"
              maxLength={5}
              value={lang}
              onChange={(e) => setLang(e.target.value)}
              onBlur={() => setSetting("voiceLanguage", lang.trim().toLowerCase())}
            />
          </div>
        </section>

        {/* Éteint par défaut : une conversation reste une conversation. On
            ouvre les tâches à l'agent quand on en veut, pas avant. */}
        <section>
          <h3 {...cn("section")}>Tasks</h3>
          <p {...cn("hint")}>
            Ouvrir les tâches à l'agent : il peut alors en créer, les faire
            avancer et y déposer ses comptes rendus de lui-même, et il voit
            celles qui sont ouvertes. Éteint, une conversation reste une
            conversation — ce qu'il fait reste dans le fil. Lancer une tâche
            depuis l'atelier ou résoudre des captures depuis l'aperçu marche
            dans les deux cas : c'est toi qui décides, pas lui.
          </p>
          <div {...cn("choices")}>
            {[
              { id: "", label: "Conversations only" },
              { id: "on", label: "Agent can use tasks" },
            ].map((o) => (
              <button
                key={o.id || "off"}
                {...cn("choice", { on: (tasks === "on") === (o.id === "on") })}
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

        {/* Un projet à deux a souvent un seul arbitre technique. Le déclarer
            n'enlève de droit à personne : c'est une consigne à l'agent, pas
            une permission — et elle est sans effet pour l'arbitre lui-même. */}
        <section>
          <h3 {...cn("section")}>Technical arbiter</h3>
          <p {...cn("hint")}>
            Qui tranche les décisions structurelles — architecture, dépendances,
            schéma de données, découpage des domaines. Renseigné, l'agent
            s'arrête devant ce genre de question au lieu de décider, et ouvre une
            tâche bloquée. Elle vit dans le dépôt : c'est par là qu'elle arrive
            sous les yeux de l'intéressé. Vide, tout se décide ici.
          </p>
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder="nobody — decide here"
              maxLength={60}
              value={arbiter}
              onChange={(e) => setArbiter(e.target.value)}
              onBlur={() => setSetting("arbiter", arbiter.trim())}
            />
          </div>
        </section>

        {/* La **forme** d'un compte rendu n'est pas réglable — l'écran a un
            composant par champ, et une structure configurable est une
            structure sur laquelle rien ne peut se construire. Le registre,
            lui, n'a aucune raison d'être le même partout. */}
        <section>
          <h3 {...cn("section")}>Report style</h3>
          <p {...cn("hint")}>
            Comment l'agent rédige ses comptes rendus de tâche. Les trois
            sections ne changent pas — ce qui a été fait, ce qu'il a vu sans le
            faire, ce qu'il reste à vérifier — mais la façon de les écrire, oui.
            Exemples : « en français, sans jargon, en te souvenant que le
            lecteur ne lit pas le code », ou « très bref, en anglais, avec les
            chemins de fichiers ».
          </p>
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder="par défaut : factuel, en citant les fichiers touchés"
              maxLength={400}
              value={report}
              onChange={(e) => setReport(e.target.value)}
              onBlur={() => setSetting("reportStyle", report.trim())}
            />
          </div>
        </section>
      </div>
    </Modal>
  );
}
