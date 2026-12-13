import { useState } from "react";
import { Check, ListChecks } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import type { Plan } from "../agentIpc";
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
 *
 * Sans `onAnswer`, c'est le même encadré une fois décidé (`PlanLine`, dans le
 * fil) : les options prises restent allumées, les autres ne se cliquent plus.
 * Un plan relu doit ressembler au plan qu'on a lu.
 */
export default function PlanCard({
  title,
  plan,
  onAnswer,
  picked: initial,
  inline = false,
}: {
  title: string;
  plan: Plan;
  onAnswer?: (text: string) => void;
  /** L'option prise par décision, `-1` pour aucune. Par défaut, la première. */
  picked?: number[];
  /** Posé dans le fil plutôt qu'au-dessus du champ : ni marge, ni plafond. */
  inline?: boolean;
}) {
  const t = useT();
  /** Pour chaque décision, l'option prise. La première est sa
   *  recommandation : c'est celle qu'on prend si tu ne touches à rien. */
  const [picked, setPicked] = useState<number[]>(
    () => initial ?? plan.choices.map(() => 0)
  );
  const live = !!onAnswer;

  const validate = () => {
    const lines = plan.choices.map(
      (c, i) => `- ${c.question} → ${c.options[picked[i]] ?? c.options[0] ?? ""}`
    );
    onAnswer?.(
      lines.length
        ? `${t("planCard.validated")}\n${t("planCard.choices")}\n${lines.join("\n")}`
        : t("planCard.validated")
    );
  };

  return (
    <div {...cn("PlanCard", { inline })}>
      {title && (
        <div {...cn("title")}>
          <ListChecks size={13} strokeWidth={1.75} />
          {title}
        </div>
      )}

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
                disabled={!live}
                onClick={() =>
                  setPicked((p) => p.map((v, k) => (k === i ? j : v)))
                }
              >
                {!live && picked[i] === j && <Check size={11} strokeWidth={2} />}
                {o}
              </button>
            ))}
          </div>
        </div>
      ))}

      {live && (
        <div {...cn("foot")}>
          <span {...cn("orelse")}>{t("planCard.orElse")}</span>
          <button {...cn(":btn", ":primary", ":sm")} onClick={validate}>
            <Check size={12} strokeWidth={2} />
            {t("planCard.validate")}
          </button>
        </div>
      )}
    </div>
  );
}
