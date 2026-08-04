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
 * **If there is nothing certain to say, it doesn't show at all.** No empty
 * frame, no failure message: a permanent panel that complains is noise, and
 * the explanation is in the modal for whoever goes looking.
 *
 * Cette règle vaut **avant** d'avoir montré quelque chose, pas après. Une
 * lecture ratée ne fait plus disparaître le panneau : elle laisse les derniers
 * chiffres connus, en retrait, avec le bouton pour réessayer. Sinon le geste
 * faisait s'évanouir le bloc *et* emportait la façon de le rattraper — deux
 * cas très différents, « je n'ai jamais rien eu » et « cette lecture-ci a
 * échoué », traités par une seule condition.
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

  if (!plan || plan.limits.length === 0) return null;

  // A gesture that queries the network **can** fail in a way that concerns us:
  // its wait is shown, unlike gestures that only write a file (§7).
  const refresh = () => {
    setBusy(true);
    void readPlan(true).finally(() => setBusy(false));
  };

  // Les chiffres sont d'avant : on le dit sur eux, sans les retirer.
  const stale = !!plan.unavailable;

  return (
    <div {...cn(":panel", "Quota", { stale })}>
      <div {...cn(":panel-title")}>
        <Gauge size={12} strokeWidth={1.75} />
        {t("plan.title")}
        {plan.tier && <span {...cn("tier")}>{plan.tier}</span>}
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

      {plan.limits.map((l) => {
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
                style={{ width: `${Math.min(100, l.percent)}%` }}
              />
            </span>
            <span {...cn("pct", { warn })}>{l.percent} %</span>
          </div>
        );
      })}
    </div>
  );
}
