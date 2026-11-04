import { useState } from "react";
import { Check, ListChecks } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import type { Plan } from "../acp";
import styles from "./PlanCard.module.scss";

const cn = getClassName(styles);

/**
 * **Le plan que l'agent propose, et qu'il attend de voir validé.**
 *
 * Un encadré à part plutôt qu'un message : un plan dans un paragraphe se lit
 * en diagonale, et c'est précisément là qu'un choix passe inaperçu. Ici, ce
 * qu'il va faire, ce qu'il laisse, et ce qui te revient — chaque décision avec
 * ses options en boutons.
 *
 * Deux réponses, comme pour une question : « Valider » envoie tes choix, et
 * écrire dans le champ corrige — c'est le texte qui part. L'agent est bloqué
 * dessus (`plan`, côté MCP) : il ne code qu'après un « validé ».
 */
export default function PlanCard({
  title,
  plan,
  onAnswer,
}: {
  title: string;
  plan: Plan;
  onAnswer: (text: string) => void;
}) {
  const t = useT();
  /** Pour chaque décision, l'option prise. La première est sa
   *  recommandation : c'est celle qu'on prend si tu ne touches à rien. */
  const [picked, setPicked] = useState<number[]>(() => plan.choices.map(() => 0));

  const validate = () => {
    const lines = plan.choices.map(
      (c, i) => `- ${c.question} → ${c.options[picked[i]] ?? c.options[0] ?? ""}`
    );
    onAnswer(
      lines.length
        ? `${t("planCard.validated")}\n${t("planCard.choices")}\n${lines.join("\n")}`
        : t("planCard.validated")
    );
  };

  return (
    <div {...cn("PlanCard")}>
      <div {...cn("title")}>
        <ListChecks size={13} strokeWidth={1.75} />
        {title}
      </div>

      <ol {...cn("steps")}>
        {plan.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>

      {plan.skip.length > 0 && (
        <>
          <div {...cn("label")}>{t("planCard.skip")}</div>
          <ul {...cn("skip")}>
            {plan.skip.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </>
      )}

      {plan.choices.map((c, i) => (
        <div key={i} {...cn("choice")}>
          <div {...cn("label")}>{c.question}</div>
          <div {...cn("options")}>
            {c.options.map((o, j) => (
              <button
                key={j}
                {...cn("option", { on: picked[i] === j })}
                onClick={() =>
                  setPicked((p) => p.map((v, k) => (k === i ? j : v)))
                }
              >
                {o}
              </button>
            ))}
          </div>
        </div>
      ))}

      <div {...cn("foot")}>
        <span {...cn("orelse")}>{t("planCard.orElse")}</span>
        <button {...cn(":btn", ":primary", ":sm")} onClick={validate}>
          <Check size={12} strokeWidth={2} />
          {t("planCard.validate")}
        </button>
      </div>
    </div>
  );
}
