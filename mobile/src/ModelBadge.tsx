import anthropic from "@lobehub/icons-static-svg/icons/anthropic.svg";
import openai from "@lobehub/icons-static-svg/icons/openai.svg";
import { familyOf } from "./models";
import type { Conversation } from "./supabase";

/**
 * Le logo du fournisseur et la famille du modèle d'une conversation : « ◆ Opus ».
 *
 * Lu dans ce que le poste publie du fil (`config`, le réglage `model`) ; rien
 * tant que le fil n'a pas été ouvert sur le poste. Logos de `@lobehub/icons`
 * (MIT), posés en masque pour prendre la couleur discrète de la ligne.
 */
export default function ModelBadge({ conv }: { conv: Conversation }) {
  const knob = conv.config?.find((k) => k.id === "model");
  const value = knob?.currentValue;
  const label = knob?.options.find((o) => o.value === value)?.name;
  const f = familyOf(value, label);
  if (!f) return null;
  const logo = f.maker === "openai" ? openai : anthropic;
  return (
    <span className="model-badge" title={label ?? value}>
      <span
        className="model-logo"
        aria-label={f.maker === "openai" ? "OpenAI" : "Anthropic"}
        style={{ WebkitMaskImage: `url("${logo}")`, maskImage: `url("${logo}")` }}
      />
      {f.name}
    </span>
  );
}
