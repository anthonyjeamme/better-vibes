import { useState } from "react";
import { Gauge, RotateCw } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { limitName, readPlan, until, usePlan } from "../store/plan";
import styles from "./Quota.module.scss";

const cn = getClassName(styles);

/**
 * What's left of the plan, in plain sight.
 *
 * **This is situation, not measurement.** The cost of what has been spent
 * stays in its modal — shown permanently it would become a score, which
 * charter §4 refuses. What's here answers another question, and one you really
 * do ask while working: *can I keep going?* Just like “the API is stopped” or
 * “the port is taken”, it's a state of the world, and it belongs beside them
 * (§3).
 *
 * Discreet by construction: three thin lines, no alert, no colour until the
 * service itself says there is something to say. A panel that gets agitated
 * every day teaches you to ignore it.
 *
 * **Le panneau ne disparaît jamais.** C'est une place qu'on prend l'habitude
 * de regarder ; un bloc qui s'efface déplace tout ce qui est en dessous et
 * apprend surtout à ne plus compter dessus. La règle d'avant — « rien de
 * certain à dire, donc rien à l'écran » — protégeait de la mauvaise chose :
 * ce qu'il ne faut pas montrer, c'est un **chiffre** dont on doute, pas le
 * cadre qui le porte.
 *
 * Sans chiffres, la place dit donc pourquoi — jeton expiré, Anthropic
 * injoignable — et garde le bouton pour réessayer. Aucun zéro n'est inventé,
 * et l'échec cesse d'emporter la façon de le rattraper.
 *
 * Les chiffres qu'on a déjà eus survivent à une lecture ratée : ils s'effacent
 * d'un cran, le motif se lit dans la modale, mais ils restent — un quota bouge
 * à l'échelle de l'heure, et celui d'il y a une minute répond encore à « je
 * peux continuer ? ».
 *
 * **Re-reading is manual, and that's temporary.** Nothing refreshes on its
 * own: opening the window, changing mode, opening the modal — otherwise the
 * value stays the one from the last glance. The button is the shortcut while
 * we wait for the real triggers, which won't be a timer: the end of an agent's
 * turn (the only moment a quota really moves) and the window regaining focus
 * (the resumption threshold, §4).
 */
export default function Quota() {
  const t = useT();
  const plan = usePlan();
  const [busy, setBusy] = useState(false);

  // A gesture that queries the network **can** fail in a way that concerns us:
  // its wait is shown, unlike gestures that only write a file (§7).
  const refresh = () => {
    setBusy(true);
    void readPlan(true, true).finally(() => setBusy(false));
  };

  const limits = plan?.limits ?? [];

  // Les chiffres sont d'avant : on le dit sur eux, sans les retirer. Sans
  // chiffres il n'y a rien à dater — c'est la ligne du motif qui parle, et
  // deux façons de dire la même chose en feraient une de trop.
  const stale = !!plan?.unavailable && limits.length > 0;

  return (
    <div {...cn(":panel", "Quota", { stale })}>
      <div {...cn(":panel-title")}>
        <Gauge size={12} strokeWidth={1.75} />
        {t("plan.title")}
        {plan?.tier && <span {...cn("tier")}>{plan.tier}</span>}
        {stale && <span {...cn("stale")}>{t("plan.stale")}</span>}
        <button
          {...cn(":icon", "refresh")}
          title={t("plan.refresh")}
          aria-label={t("plan.refresh")}
          disabled={busy}
          onClick={refresh}
        >
          <RotateCw size={11} strokeWidth={2} {...cn("spin", { busy })} />
        </button>
      </div>

      {/* Rien à montrer : on dit pourquoi, à la place des barres. `null` est
          la première lecture, pas un échec — elle a son mot à elle. */}
      {limits.length === 0 && (
        <p {...cn("why")}>
          {plan ? t(`plan.${plan.unavailable ?? "noLimits"}`) : t("plan.reading")}
        </p>
      )}

      {limits.map((l) => {
        const warn = l.severity !== "normal";
        return (
          <div
            key={l.kind + (l.scope ?? "")}
            {...cn("row")}
            // The deadline takes up no room: it's there for whoever looks for
            // it, it has no business occupying a line permanently.
            title={t("plan.resets", { name: limitName(l, false, t), when: until(l.resetsAt) })}
          >
            <span {...cn("label")}>{limitName(l, true, t)}</span>
            <span {...cn("bar")}>
              <span
                {...cn("fill", { warn })}
                style={{ width: `${Math.min(100, l.percent ?? 0)}%` }}
              />
            </span>
            {/* Sans pourcentage, l'état que le fournisseur a donné : on
                n'invente pas de chiffre. */}
            <span {...cn("pct", { warn })}>
              {l.percent !== null ? `${l.percent} %` : t(`plan.state.${l.severity}`)}
            </span>
          </div>
        );
      })}
    </div>
  );
}
