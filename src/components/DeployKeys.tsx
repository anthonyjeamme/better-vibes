import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import type { Project } from "../types";
import styles from "./DeployKeys.module.scss";

const cn = getClassName(styles);

/** Miroir de `deploys.rs` : une clé se montre par son nom, jamais par sa
 *  valeur. */
export interface DeployKey {
  id: string;
  provider: string;
  /** Le nom donné à l'ajout — c'est lui qui distingue deux clés d'un même
   *  compte. */
  label: string;
  /** Le compte qu'elle ouvre, lu chez le fournisseur : la preuve qu'elle
   *  marche. */
  account: string;
  /** Le projet auquel elle est réservée. Vide : commune au poste. */
  project: string;
}

/**
 * Les clés qui ouvrent les comptes de déploiement.
 *
 * **Elles sont du poste, pas du projet.** Un jeton ouvre un compte, et un
 * compte porte plusieurs dépôts : rangées par projet, elles se recollaient
 * une fois par dépôt, et se remplaçaient autant de fois le jour où le jeton
 * tourne. Ce qui appartient au projet, c'est **la cible** — ce qu'on suit se
 * choisit dans le panneau Déploiements, et reste versionné avec lui.
 *
 * **Sauf celles qui n'ouvrent que lui.** Un jeton de projet Railway, un compte
 * qu'on ne sert qu'à un client : celles-là s'ajoutent depuis les options du
 * projet (`projectId` donné), et restent réservées à lui. Chaque écran ne
 * touche que les siennes et montre les autres en lecture — les préférences
 * disent à quel projet une clé est réservée, les options du projet disent
 * lesquelles sont communes. Ainsi on voit, des deux côtés, tout ce qui
 * s'applique.
 *
 * La valeur, elle, ne remonte jamais ici : le coffre du système la garde, cet
 * écran ne connaît que des noms.
 */
export default function DeployKeys({ projectId }: { projectId?: string }) {
  const t = useT();
  const [keys, setKeys] = useState<DeployKey[]>([]);
  /** Les noms des projets, pour dire à qui une clé est réservée. Seulement
   *  dans les préférences : dans les options d'un projet, c'est lui. */
  const [names, setNames] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  /** Le fournisseur choisi. */
  const [type, setType] = useState("vercel");
  /** Le nom donné à la clé. Vide : on prendra le compte qu'elle ouvre. */
  const [name, setName] = useState("");
  /** Pour qu'Entrée, dans le champ du nom, mène à la clé plutôt que nulle
   *  part : le nom seul ne peut rien valider, et une touche qui ne fait rien
   *  se lit comme une panne. */
  const box = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void invoke<DeployKey[]>("deploy_keys_list", { projectId })
      .then(setKeys)
      .catch(() => {});
  }, [projectId]);

  useEffect(() => {
    if (projectId) return;
    void invoke<Project[]>("list_projects")
      .then((list) => setNames(Object.fromEntries(list.map((p) => [p.id, p.name]))))
      .catch(() => {});
  }, [projectId]);

  /** Une clé que cet écran peut retirer : les communes aux préférences, les
   *  réservées dans les options de leur projet. */
  const mine = (k: DeployKey) => (projectId ? k.project === projectId : !k.project);

  const add = async () => {
    if (!value.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      setKeys(
        await invoke<DeployKey[]>("deploy_key_add", {
          provider: type,
          label: name,
          token: value,
          projectId,
        })
      );
      setName("");
      setValue("");
      setAdding(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) =>
    setKeys(
      await invoke<DeployKey[]>("deploy_key_remove", { id, projectId }).catch(() => keys)
    );

  return (
    <>
      {keys.map((k) => (
        <div key={k.id} {...cn("stored")}>
          <Check size={13} strokeWidth={2.5} />
          <span {...cn("keyLabel")}>{k.label}</span>
          {/* Le compte derrière le nom, et seulement s'il en dit autre chose :
              deux clés du même compte sont le cas courant, et le répéter en
              gros ne distinguerait rien. */}
          {k.account && k.account !== k.label && (
            <span {...cn("keyWho")}>{k.account}</span>
          )}
          <span {...cn(":pill")}>{k.provider}</span>
          {/* Celles de l'autre écran se montrent, avec ce qui les en distingue,
              et se retirent là-bas : chacun ne défait que ce qu'il fait. */}
          {mine(k) ? (
            <button {...cn("clear")} onClick={() => void remove(k.id)}>
              {t("common.remove")}
            </button>
          ) : (
            <span {...cn("scope")}>
              {k.project
                ? t("prefs.deployKeyOnly", { name: names[k.project] ?? k.project })
                : t("prefs.deployKeyShared")}
            </span>
          )}
        </div>
      ))}

      {!adding ? (
        <button {...cn(":btn", ":sm")} onClick={() => setAdding(true)}>
          {t("common.add")}
        </button>
      ) : (
        <>
          {/* Le fournisseur d'abord : c'est lui qui décide de ce qu'on peut
              suivre ensuite, et la clé n'a de sens que rapportée à lui. */}
          <div {...cn("types")}>
            {[
              { id: "vercel", label: "Vercel" },
              { id: "railway", label: "Railway" },
            ].map((p) => (
              <button
                key={p.id}
                {...cn("type", { on: type === p.id })}
                onClick={() => setType(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {/* Le nom avant la clé : c'est le champ qu'on remplit en pensant à ce
              qu'on ajoute, et il n'est pas obligatoire — laissé vide, le compte
              lu chez le fournisseur fera l'étiquette. */}
          <div {...cn("field")}>
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder={t("prefs.deployKeyName")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                if (value.trim()) void add();
                else box.current?.focus();
              }}
            />
          </div>
          <div {...cn("field")}>
            <input
              ref={box}
              type="password"
              spellCheck={false}
              autoComplete="off"
              placeholder={t("prefs.deployKey")}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && value.trim()) void add();
              }}
            />
            <button
              {...cn(":btn", ":sm", ":primary")}
              disabled={!value.trim() || busy}
              onClick={() => void add()}
            >
              {busy ? "…" : t("common.done")}
            </button>
          </div>
        </>
      )}

      {error && <p {...cn("error")}>{error}</p>}
    </>
  );
}
