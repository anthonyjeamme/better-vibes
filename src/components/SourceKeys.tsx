import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Bot } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Help from "./Help";
import styles from "./SourceKeys.module.scss";

const cn = getClassName(styles);

/** Miroir de `agentfile::Key` : un nom, jamais une valeur. */
interface Key {
  name: string;
  slot: string;
  present: boolean;
}

/**
 * Les clés qu'attendent les agents autonomes de ce projet.
 *
 * Leurs noms viennent des fichiers du projet (`sources.json`, `mcp.json`) ; leur
 * valeur se saisit ici et va au coffre du système, d'où elle ne remonte jamais.
 * Aucune clé attendue : rien à montrer.
 */
export default function SourceKeys({ projectId }: { projectId: string }) {
  const t = useT();
  const [keys, setKeys] = useState<Key[]>([]);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    () =>
      invoke<Key[]>("source_keys", { projectId })
        .then(setKeys)
        .catch((e) => setError(String(e))),
    [projectId]
  );
  useEffect(() => void reload(), [reload]);

  if (!keys.length && !error) return null;

  const act = (what: Promise<unknown>, slot: string) => {
    setError(null);
    void what
      .then(() => {
        setTyped((was) => ({ ...was, [slot]: "" }));
        return reload();
      })
      .catch((e) => setError(String(e)));
  };

  return (
    <section {...cn("SourceKeys")}>
      <h3 {...cn(":settings-section")}>
        <Bot size={12} strokeWidth={1.75} />
        {t("sourceKeys.title")}
        <Help>{t("sourceKeys.hint")}</Help>
      </h3>
      {keys.map((k) => (
        <form
          key={k.slot}
          {...cn("row")}
          onSubmit={(e) => {
            e.preventDefault();
            const value = typed[k.slot]?.trim();
            if (value) act(invoke("secret_set", { projectId, name: k.slot, value }), k.slot);
          }}
        >
          <label {...cn("name")} htmlFor={k.slot}>
            {k.name}
          </label>
          <input
            id={k.slot}
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={t(k.present ? "sourceKeys.present" : "sourceKeys.absent")}
            value={typed[k.slot] ?? ""}
            onChange={(e) => setTyped({ ...typed, [k.slot]: e.target.value })}
          />
          <button type="submit" disabled={!typed[k.slot]?.trim()}>
            {t("sourceKeys.save")}
          </button>
          {k.present && (
            <button
              type="button"
              onClick={() => act(invoke("secret_clear", { projectId, name: k.slot }), k.slot)}
            >
              {t("sourceKeys.remove")}
            </button>
          )}
        </form>
      ))}
      {error && <p {...cn("error")}>{error}</p>}
    </section>
  );
}
