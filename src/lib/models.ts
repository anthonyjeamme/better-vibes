/**
 * Qui fait le modèle d'une conversation, et sa famille en un mot.
 *
 * Déduit de la valeur du réglage `model` (et de son nom affiché quand la valeur
 * ne dit rien, comme `default`) : `opus` → Anthropic · Opus,
 * `gpt-6.3-astra` → OpenAI · Astra, `codex:gpt-6-luna` → OpenAI · Luna.
 * Rien de deviné au-delà : une valeur qu'on ne reconnaît pas ne donne rien.
 *
 * Le même fichier existe côté téléphone (`mobile/src/models.ts`) : les deux
 * applications ne partagent pas de code.
 */

export type Maker = "anthropic" | "openai";

export interface Family {
  maker: Maker;
  /** Le nom court : « Opus », « Astra »… ou le fournisseur quand on ne sait pas mieux. */
  name: string;
}

const CLAUDE_FAMILIES = ["fable", "opus", "sonnet", "haiku"];

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function familyOf(value?: string | null, label?: string | null): Family | null {
  if (!value) return null;
  const v = value.toLowerCase();
  const l = (label ?? "").toLowerCase();
  const [prefix, rest] = v.includes(":") ? (v.split(":", 2) as [string, string]) : ["", v];
  const openai = prefix === "codex" || rest.startsWith("gpt") || /^o\d/.test(rest);
  if (openai) {
    // `gpt-6.3-astra` : le dernier mot, quand c'en est un.
    const last = rest.split("-").pop() ?? "";
    return { maker: "openai", name: /^[a-z]+$/.test(last) && last !== "gpt" ? cap(last) : "GPT" };
  }
  const found =
    CLAUDE_FAMILIES.find((f) => rest.includes(f)) ?? CLAUDE_FAMILIES.find((f) => l.includes(f));
  if (found) return { maker: "anthropic", name: cap(found) };
  if (prefix === "claude" || rest.startsWith("claude") || rest === "default") {
    return { maker: "anthropic", name: "Claude" };
  }
  return null;
}
