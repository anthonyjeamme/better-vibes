import { useState } from "react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import type { ElicitationAction, ElicitationField, ElicitationRequest } from "../agentIpc";
import styles from "./Elicitation.module.scss";

const cn = getClassName(styles);

/** Les choix d'un champ, quelle que soit la forme que le schéma leur donne. */
function choicesOf(f: ElicitationField): { value: string; label: string }[] | null {
  if (f.oneOf) return f.oneOf.map((o) => ({ value: o.const, label: o.title ?? o.const }));
  if (f.enum) return f.enum.map((v, i) => ({ value: v, label: f.enumNames?.[i] ?? v }));
  if (f.items?.anyOf) {
    return f.items.anyOf.map((o) => ({ value: o.const, label: o.title ?? o.const }));
  }
  if (f.items?.enum) return f.items.enum.map((v) => ({ value: v, label: v }));
  return null;
}

function initial(f: ElicitationField): unknown {
  if (f.default !== undefined) return f.default;
  if (f.type === "boolean") return false;
  if (f.type === "array") return [];
  return "";
}

/**
 * Ce qu'un serveur MCP demande à l'humain, et la réponse rendue telle quelle.
 *
 * **Le plus souvent, il n'y a pas de champ du tout** : une confirmation avant
 * un geste destructeur, un message et deux boutons. Le formulaire n'est là que
 * pour les serveurs qui en veulent un.
 *
 * Fermer le fil sans répondre laisse le serveur suspendu — c'est pourquoi il
 * n'y a pas de croix : on accepte ou on refuse.
 */
export default function Elicitation({
  request,
  onAnswer,
}: {
  request: ElicitationRequest;
  onAnswer: (action: ElicitationAction, content: Record<string, unknown> | null) => void;
}) {
  const t = useT();
  const schema = request.params.requestedSchema;
  const fields = Object.entries(schema?.properties ?? {});
  const required = new Set(schema?.required ?? []);
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(fields.map(([k, f]) => [k, initial(f)]))
  );
  const put = (k: string, v: unknown) => setValues((all) => ({ ...all, [k]: v }));

  /** Ce qui part au serveur : des nombres pour les nombres, et rien pour un
   *  champ facultatif laissé vide — un `""` n'est pas une absence. */
  const content = () => {
    const out: Record<string, unknown> = {};
    for (const [k, f] of fields) {
      const v = values[k];
      if (v === "" || v === undefined) continue;
      out[k] = f.type === "number" || f.type === "integer" ? Number(v) : v;
    }
    return out;
  };

  const missing = fields.some(([k]) => {
    const v = values[k];
    return required.has(k) && (v === "" || v === undefined || (Array.isArray(v) && !v.length));
  });

  return (
    <div {...cn("Elicitation")}>
      <div {...cn("title")}>{t("conversation.elicitation")}</div>
      {request.params.message && <div {...cn("message")}>{request.params.message}</div>}

      {fields.map(([k, f]) => {
        const label = `${f.title ?? k}${required.has(k) ? " *" : ""}`;
        const choices = choicesOf(f);
        const v = values[k];

        if (f.type === "boolean") {
          return (
            <label key={k} {...cn("check")}>
              <input type="checkbox" checked={!!v} onChange={(e) => put(k, e.target.checked)} />
              <span>{label}</span>
            </label>
          );
        }
        if (f.type === "array" && choices) {
          const picked = new Set(Array.isArray(v) ? (v as string[]) : []);
          return (
            <fieldset key={k} {...cn("field")}>
              <legend>{label}</legend>
              {choices.map((c) => (
                <label key={c.value} {...cn("check")}>
                  <input
                    type="checkbox"
                    checked={picked.has(c.value)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(c.value);
                      else next.delete(c.value);
                      put(k, [...next]);
                    }}
                  />
                  <span>{c.label}</span>
                </label>
              ))}
            </fieldset>
          );
        }
        return (
          <label key={k} {...cn("field")}>
            <span>{label}</span>
            {choices ? (
              <select value={String(v ?? "")} onChange={(e) => put(k, e.target.value)}>
                {!required.has(k) || v === "" ? <option value="" /> : null}
                {choices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={f.type === "number" || f.type === "integer" ? "number" : "text"}
                step={f.type === "integer" ? 1 : undefined}
                value={String(v ?? "")}
                onChange={(e) => put(k, e.target.value)}
              />
            )}
            {f.description && <small>{f.description}</small>}
          </label>
        );
      })}

      <div {...cn("actions")}>
        <button
          {...cn(":btn", ":sm", ":primary")}
          disabled={missing}
          onClick={() => onAnswer("accept", content())}
        >
          {t("conversation.elicitAccept")}
        </button>
        <button {...cn(":btn", ":sm", ":ghost")} onClick={() => onAnswer("decline", null)}>
          {t("conversation.elicitDecline")}
        </button>
      </div>
    </div>
  );
}
