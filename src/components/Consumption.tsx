import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { thermometer } from "../lib/thermometer";
import { tasks as taskApi, type Task } from "../tasks";
import { limitName, until, usePlan, type Plan } from "../store/plan";
import Modal from "./Modal";
import SessionList, { type Cost } from "./SessionList";
import { providerName } from "../lib/providers";
import styles from "./Consumption.module.scss";

const cn = getClassName(styles);

interface Bucket {
  messages: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  /** `null` quand aucun modèle du lot n'a de prix connu — un forfait (Codex)
   *  n'est pas gratuit, il est sans prix à l'unité. */
  cost: number | null;
  costUncached: number | null;
  partial: boolean;
}

interface Slice extends Bucket {
  name: string;
  /** Le fournisseur, pour un modèle ou un fil. */
  provider?: string;
}

interface Usage {
  total: Bucket;
  byModel: Slice[];
  bySource: Slice[];
  byTool: Slice[];
  bySession: Slice[];
  /** Le total par fournisseur : `claude`, `codex`. */
  byProvider: Slice[];
  sessions: number;
  sidechains: number;
  unpriced: string[];
}

/**
 * Where a source code lands in the catalogue.
 *
 * Rust names the origins — `conversation`, `execution`, `terminal`, `tool` —
 * and stops there. Charter §3: the model produces data, the client produces
 * the wording. Anything not in this table is shown as it came, which is how a
 * new origin appears on screen instead of vanishing. Model rows go through the
 * same component and are never in it: a model name is not translated.
 */
const LABELS: Record<string, string> = {
  conversation: "usage.kindConversation",
  execution: "usage.kindWork",
  terminal: "usage.kindTerminal",
  tool: "usage.kindTool",
};

/**
 * What each origin means.
 *
 * Without this, "work" and "tool" look alike when they are not remotely the
 * same spend: one is work that was asked for, the other is what the tool burns
 * to keep itself standing.
 */
const HINTS: Record<string, string> = {
  conversation: "usage.hintConversation",
  execution: "usage.hintWork",
  terminal: "usage.hintTerminal",
  tool: "usage.hintTool",
};

/**
 * Tokens are read by order of magnitude, never digit by digit.
 *
 * A billion and a half written out in full is a string nobody reads, they
 * count it on their fingers. What you want from a running total is its scale.
 */
const tokens = (v: number) => {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} G`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)} k`;
  return String(v);
};

/**
 * Money, where the language shows: `$1,234` in English, `1 234 $` in French.
 *
 * Below ten dollars the cents say something; above it they don't.
 */
const money = (v: number | null) => {
  // Sans prix connu : un tiret, pas zéro — zéro se lirait « gratuit ».
  if (v === null) return "—";
  const fr = locale() === "fr";
  const n =
    v === 0
      ? "0"
      : v < 10
        ? v.toFixed(2)
        : Math.round(v).toLocaleString(fr ? "fr-FR" : "en-US");
  return fr ? `${n} $` : `$${n}`;
};

const count = (v: number) => v.toLocaleString(locale() === "fr" ? "fr-FR" : "en-US");

const pct = (part: number, whole: number) =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)} %` : "—";

/**
 * One slice of the total, with its share drawn.
 *
 * The bar isn't decoration: it's what makes a six-line list comparable at a
 * glance, without reading a single number.
 */
function Row({ s, of, note }: { s: Slice; of: number; note?: string }) {
  const t = useT();
  const key = LABELS[s.name];
  return (
    <div {...cn("row")} title={note}>
      <span {...cn("label")}>{key ? t(key) : s.name}</span>
      <span {...cn("bar")}>
        <span
          {...cn("fill")}
          style={{ width: `${of > 0 ? ((s.cost ?? 0) / of) * 100 : 0}%` }}
        />
      </span>
      <span {...cn("num")}>{tokens(s.messages)}</span>
      <span {...cn("num", "strong")}>
        {money(s.cost)}
        {s.partial && "*"}
      </span>
    </div>
  );
}

/**
 * What's left of the plan.
 *
 * **This is not the same thing as the rest of this modal**, which is why a
 * rule separates them: below we measure what *this project* cost, here we look
 * at what's left before work stops — across the whole account, every project,
 * terminal included.
 *
 * When in doubt we show nothing, and say why. A wrong quota is worse than a
 * missing one: it answers "yes" to "can I keep going?".
 */
function PlanSection({ plan }: { plan: Plan | null }) {
  const t = useT();
  if (!plan) return <p {...cn("hint")}>{t("plan.reading")}</p>;

  const groups = [...new Set(plan.limits.map((l) => l.group))];

  return (
    <section>
      <h3 {...cn("section")}>
        {t("usage.plan")}
        {plan.tier && <span {...cn("tier")}>{plan.tier}</span>}
      </h3>

      {plan.unavailable && <p {...cn("hint")}>{t(`plan.${plan.unavailable}`)}.</p>}

      {groups.map((g) => (
        <div key={g} {...cn("rows")}>
          {plan.limits
            .filter((l) => l.group === g)
            .map((l) => (
              <div key={l.kind + (l.scope ?? "")} {...cn("quota")}>
                <span {...cn("label")}>
                  {limitName(l, false, t)}
                  <small>{until(l.resetsAt)}</small>
                </span>
                <span {...cn("bar")}>
                  <span
                    {...cn("fill", { warn: l.severity !== "normal" })}
                    style={{ width: `${Math.min(100, l.percent ?? 0)}%` }}
                  />
                </span>
                <span {...cn("num", "strong")}>
                  {l.percent !== null ? `${l.percent} %` : t(`plan.state.${l.severity}`)}
                </span>
              </div>
            ))}
        </div>
      ))}
    </section>
  );
}

/**
 * What the tool spent.
 *
 * **We measure the machine, never the person.** Charter §4 forbids counting
 * activity — a tool that congratulates you for launching a lot trains you to
 * launch a lot. Nothing here is anyone's performance: these are tokens and
 * dollars, which are properties of the tool. No daily total, no series, no
 * period-over-period comparison — a number that goes up would become a score
 * again.
 *
 * The screen has one thesis to check, and only one: *better for less*. Hence
 * its shape — the real cost and, beside it, what the same work would have cost
 * without cache. The rest is only there to say where the gap comes from.
 */
export default function Consumption({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [u, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState("");
  /**
   * Two independent reads, deliberately. The local measurement is a fact on
   * disk; the plan is a question put to the network, which may go unanswered.
   * Chaining them would drop the first along with the second.
   *
   * The plan comes from the shared store — the side panel already watches the
   * same thing, and one thing is asked for once.
   */
  const plan = usePlan();

  /**
   * Les tâches, pour le thermomètre et pour lui seul.
   *
   * Lues à part de la consommation : ce sont deux sources sans rapport — le
   * stockage de Claude d'un côté, les fichiers du dépôt de l'autre — et la
   * seconde ne doit pas emporter la première si elle échoue. Un projet sans
   * tâche rend une liste vide, et le rapport se dit absent plutôt que faux.
   */
  const [list, setList] = useState<Task[]>([]);

  useEffect(() => {
    void invoke<Usage>("usage_read", { projectId })
      .then(setUsage)
      .catch((e) => setError(String(e)));
    void taskApi.list(projectId).then(setList).catch(() => setList([]));
  }, [projectId]);

  const total = u?.total;
  const inputAll = total
    ? total.input + total.cacheWrite + total.cacheRead
    : 0;
  const saved =
    total && total.cost !== null && total.costUncached !== null
      ? total.costUncached - total.cost
      : null;
  /** L'échelle des barres : le coût total, ou rien s'il est inconnu. */
  const scale = total?.cost ?? 0;

  /**
   * Les trois rapports, dérivés de ce qui est déjà là.
   *
   * Le coût pris est celui de l'**exécution** seule : c'est ce qu'une tâche
   * consomme. Y mêler les conversations ferait monter le chiffre chaque fois
   * qu'on discute, c'est-à-dire précisément quand on ne produit pas de tâche.
   */
  const work = (u?.bySource ?? []).find((s) => s.name === "execution");
  const kpi = thermometer(u?.bySession ?? [], work?.cost ?? 0, list);
  const byProvider = u?.byProvider ?? [];

  // Cost per thread, indexed so the right-hand column only has to join on the
  // identifier. It describes the threads, we price them: two reads, neither
  // redoing the other's work.
  const costs: Record<string, Cost> = Object.fromEntries(
    (u?.bySession ?? []).map((s) => [
      s.name,
      { cost: s.cost, messages: s.messages },
    ])
  );

  return (
    <Modal
      title={t("usage.title")}
      subtitle={t("usage.subtitle")}
      onClose={onClose}
      wide
      fill
    >
      <div {...cn("Split")}>
      <div {...cn("Consumption")}>
        <PlanSection plan={plan} />

        {/* The rule says what follows changes nature: above it, the plan's
            allowance, which covers the whole account and is asked over the
            network; below it, what this project cost, which is a fact on
            disk. Confusing the two would be the worst possible reading. */}
        <div {...cn("split")} />

        {error && <p {...cn("hint")}>{error}</p>}

        {/* The first read walks the session files; later ones pick up where
            they stopped. */}
        {!u && !error && <p {...cn("hint")}>{t("usage.reading")}</p>}

        {total && total.messages === 0 && (
          <p {...cn("hint")}>{t("usage.empty")}</p>
        )}

        {u && total && total.messages > 0 && (
          <>
            {/* The number this screen exists for. The cost alone says
                nothing — it's the gap with the same work uncached that
                carries the thesis. */}
            <section {...cn("head")}>
              <div {...cn("figure")}>
                <span {...cn("cost")}>{money(total.cost)}</span>
                <span {...cn("since")}>
                  {t("usage.answers", {
                    count: count(total.messages),
                    sessions: u.sessions,
                  })}
                </span>
              </div>
              <div {...cn("figure", "muted")}>
                <span {...cn("cost")}>{money(total.costUncached)}</span>
                <span {...cn("since")}>
                  {saved === null
                    ? t("usage.withoutCacheUnknown")
                    : t("usage.withoutCache", { saved: money(saved) })}
                </span>
              </div>
            </section>

            {/* **Trois rapports, sous le total qu'ils qualifient.** Un total
                qui monte ne dit pas s'il monte parce qu'on travaille plus ou
                parce qu'on travaille mal ; ces trois-là répondent. Un chiffre
                qu'on ne peut pas encore calculer s'affiche absent — « — » et
                pas zéro, qui se lirait comme une bonne nouvelle. */}
            <section>
              <h3 {...cn("section")}>{t("usage.kpi")}</h3>
              <div {...cn("rows")}>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.perTask")}</span>
                  <span {...cn("num")}>
                    {kpi.perTask === null ? "—" : money(kpi.perTask)}
                  </span>
                  <span {...cn("num", "faint")}>
                    {t("usage.perTaskOf", { n: String(kpi.closed) })}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.threadLength")}</span>
                  <span {...cn("num")}>{kpi.median ?? "—"}</span>
                  <span {...cn("num", "faint")}>
                    {kpi.p90 === null ? "" : t("usage.p90", { n: String(kpi.p90) })}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.checksDone")}</span>
                  <span {...cn("num")}>
                    {kpi.written === 0 ? "—" : `${kpi.done}/${kpi.written}`}
                  </span>
                  <span {...cn("num", "faint")}>
                    {kpi.written === 0 ? t("usage.checksNone") : pct(kpi.done, kpi.written)}
                  </span>
                </div>
              </div>
              <p {...cn("hint")}>{t("usage.kpiHint")}</p>
            </section>

            <section>
              <h3 {...cn("section")}>{t("usage.input")}</h3>
              <div {...cn("rows")}>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.fresh")}</span>
                  <span {...cn("num")}>{tokens(total.input)}</span>
                  <span {...cn("num", "faint")}>
                    {pct(total.input, inputAll)}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.cacheWrite")}</span>
                  <span {...cn("num")}>{tokens(total.cacheWrite)}</span>
                  <span {...cn("num", "faint")}>
                    {pct(total.cacheWrite, inputAll)}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.cacheRead")}</span>
                  <span {...cn("num")}>{tokens(total.cacheRead)}</span>
                  <span {...cn("num", "strong")}>
                    {pct(total.cacheRead, inputAll)}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>{t("usage.output")}</span>
                  <span {...cn("num")}>{tokens(total.output)}</span>
                  <span {...cn("num", "faint")}>—</span>
                </div>
              </div>
              <p {...cn("hint")}>{t("usage.cacheHint")}</p>
            </section>

            {/* Who asked for these tokens. The line that matters for the
                thesis is `tool`: it's the only spend nobody watches go by,
                since it has no interlocutor. */}
            <section>
              <h3 {...cn("section")}>{t("usage.whoAsked")}</h3>
              <div {...cn("rows")}>
                {u.bySource.map((s) => (
                  <Row
                    key={s.name}
                    s={s}
                    of={scale}
                    note={HINTS[s.name] && t(HINTS[s.name])}
                  />
                ))}
              </div>
              <p {...cn("hint")}>
                {u.bySource.map((s, i) =>
                  HINTS[s.name] ? (
                    <span key={s.name}>
                      {i > 0 && " "}
                      <b>{t(LABELS[s.name])}</b> — {t(HINTS[s.name])}.
                    </span>
                  ) : null
                )}
              </p>
            </section>

            {u.byTool.length > 0 && (
              <section>
                <h3 {...cn("section")}>{t("usage.background")}</h3>
                <div {...cn("rows")}>
                  {u.byTool.map((s) => (
                    <Row key={s.name} s={s} of={scale} />
                  ))}
                </div>
              </section>
            )}

            {/* Chez qui ces jetons ont été pris. Une seule ligne ne dit rien :
                la tranche ne paraît que quand les deux ont travaillé. */}
            {byProvider.length > 1 && (
              <section>
                <h3 {...cn("section")}>{t("usage.provider")}</h3>
                <div {...cn("rows")}>
                  {byProvider.map((s) => (
                    <Row key={s.name} s={{ ...s, name: providerName(s.name) }} of={scale} />
                  ))}
                </div>
              </section>
            )}

            <section>
              <h3 {...cn("section")}>{t("usage.model")}</h3>
              <div {...cn("rows")}>
                {u.byModel.map((s) => (
                  <Row key={s.name} s={s} of={scale} />
                ))}
              </div>
            </section>

            {u.sidechains > 0 && (
              <p {...cn("hint")}>
                {t("usage.sidechains", { count: count(u.sidechains) })}
              </p>
            )}

            {/* We name what we can't price rather than estimating it at the
                neighbour's rate: a wrong number costs more than a missing
                one, because you don't know it's wrong. */}
            {u.unpriced.length > 0 && (
              <p {...cn("hint")}>
                {t("usage.unpriced", { models: u.unpriced.join(", ") })}
              </p>
            )}
          </>
        )}
      </div>

      {/* On the right, the threads themselves. The left column says *how
          much* and *of what nature*; this one says **which** — and lets you
          go and look. Without it a total can't be checked: you read a number
          with no way back to what produced it. */}
      <SessionList projectId={projectId} costs={costs} />
      </div>
    </Modal>
  );
}
