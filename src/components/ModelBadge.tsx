import anthropic from "@lobehub/icons-static-svg/icons/anthropic.svg";
import openai from "@lobehub/icons-static-svg/icons/openai.svg";
import { familyOf } from "../lib/models";

/**
 * Le logo du fournisseur et la famille du modèle, en un mot : « ◆ Opus ».
 *
 * Les logos sont ceux de `@lobehub/icons` (MIT), pas des dessins à nous. Posés
 * en **masque** plutôt qu'en image : ils prennent la couleur du texte autour,
 * donc restent discrets et suivent le thème clair ou sombre.
 */
export default function ModelBadge({
  value,
  label,
  className,
}: {
  value?: string | null;
  label?: string | null;
  className?: string;
}) {
  const f = familyOf(value, label);
  if (!f) return null;
  const logo = f.maker === "openai" ? openai : anthropic;
  const maker = f.maker === "openai" ? "OpenAI" : "Anthropic";
  return (
    <span
      className={className}
      title={`${maker} · ${label || value}`}
      style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}
    >
      <span
        aria-label={maker}
        style={{
          width: "0.95em",
          height: "0.95em",
          flex: "none",
          backgroundColor: "currentColor",
          WebkitMask: `url("${logo}") center / contain no-repeat`,
          mask: `url("${logo}") center / contain no-repeat`,
        }}
      />
      {f.name}
    </span>
  );
}
