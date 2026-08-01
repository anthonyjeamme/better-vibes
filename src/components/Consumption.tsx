import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { limitName, until, usePlan, type Plan } from "../store/plan";
import Modal from "./Modal";
import SessionList, { type Cost } from "./SessionList";
import styles from "./Consumption.module.scss";

const cn = getClassName(styles);

interface Bucket {
  messages: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  cost: number;
  costUncached: number;
  partial: boolean;
}

interface Slice extends Bucket {
  name: string;
}

interface Usage {
  total: Bucket;
  byModel: Slice[];
  bySource: Slice[];
  byTool: Slice[];
  bySession: Slice[];
  sessions: number;
  sidechains: number;
  unpriced: string[];
}

/**
 * Ce que chaque provenance veut dire.
 *
 * Sans ça, « exécution » et « outil » se ressemblent alors qu'ils ne sont pas
 * du tout la même dépense : l'une est du travail qu'on a demandé, l'autre est
 * ce que l'outil consomme pour se tenir debout.
 */
const SOURCES: Record<string, string> = {
  terminal: "hors de cet outil, en ligne de commande",
  conversation: "un échange — quelqu'un est en face",
  exécution: "résolution de tâche, séance, question sur un log",
  outil: "agents jetables : découpe, titrage, analyses",
};

/**
 * Les tokens se lisent par ordre de grandeur, jamais au chiffre près.
 *
 * Un milliard et demi écrit en entier est une suite qu'on ne lit pas, on la
 * compte du doigt. Ce qu'on veut savoir d'un cumul, c'est son échelle.
 */
const tokens = (v: number) => {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} G`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)} k`;
  return String(v);
};

/** Sous dix dollars les centimes disent quelque chose ; au-delà, non. */
const money = (v: number) => {
  if (v === 0) return "0 $";
  if (v < 10) return `${v.toFixed(2)} $`;
  return `${Math.round(v).toLocaleString("fr-FR")} $`;
};

const pct = (part: number, whole: number) =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)} %` : "—";

/**
 * Une tranche du total, avec sa part dessinée.
 *
 * La barre n'est pas un ornement : c'est ce qui rend une liste de six lignes
 * comparable d'un coup d'œil, sans lire un seul nombre.
 */
function Row({ s, of, note }: { s: Slice; of: number; note?: string }) {
  return (
    <div {...cn("row")} title={note}>
      <span {...cn("label")}>{s.name}</span>
      <span {...cn("bar")}>
        <span
          {...cn("fill")}
          style={{ width: `${of > 0 ? (s.cost / of) * 100 : 0}%` }}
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
 * Ce qu'il reste du forfait.
 *
 * **Ce n'est pas la même chose que le reste de cette modale**, et c'est pour ça
 * qu'un trait les sépare : en dessous on mesure ce que *ce projet* a coûté, ici
 * on regarde ce qu'il reste avant de ne plus pouvoir travailler — sur le compte
 * entier, tous projets confondus, terminal compris.
 *
 * En cas de doute on n'affiche rien, et on dit pourquoi. Un quota faux est pire
 * qu'un quota absent : il répond « oui » à « est-ce que je peux continuer ? ».
 */
function PlanSection({ plan }: { plan: Plan | null }) {
  if (!plan) return <p {...cn("hint")}>Lecture du forfait…</p>;

  const groups = [...new Set(plan.limits.map((l) => l.group))];

  return (
    <section>
      <h3 {...cn("section")}>
        Forfait Claude
        {plan.tier && <span {...cn("tier")}>{plan.tier}</span>}
      </h3>

      {plan.unavailable && <p {...cn("hint")}>{plan.unavailable}.</p>}

      {groups.map((g) => (
        <div key={g} {...cn("rows")}>
          {plan.limits
            .filter((l) => l.group === g)
            .map((l) => (
              <div key={l.kind + (l.scope ?? "")} {...cn("quota")}>
                <span {...cn("label")}>
                  {limitName(l)}
                  <small>{until(l.resetsAt)}</small>
                </span>
                <span {...cn("bar")}>
                  <span
                    {...cn("fill", { warn: l.severity !== "normal" })}
                    style={{ width: `${Math.min(100, l.percent)}%` }}
                  />
                </span>
                <span {...cn("num", "strong")}>{l.percent} %</span>
              </div>
            ))}
        </div>
      ))}
    </section>
  );
}

/**
 * Ce que l'outil a dépensé.
 *
 * **On mesure la machine, jamais la personne.** La charte §4 interdit de
 * compter l'activité — un outil qui félicite d'avoir beaucoup lancé entraîne à
 * beaucoup lancer. Rien ici n'est une performance de quelqu'un : ce sont des
 * tokens et des dollars, qui sont des propriétés de l'outil. Aucun total du
 * jour, aucune série, aucune comparaison d'une période à l'autre — un chiffre
 * qui monte redeviendrait un score.
 *
 * L'écran a une thèse à vérifier, et une seule : *faire mieux avec moins
 * cher*. D'où sa forme — le coût réel et, à côté, ce que la même chose aurait
 * coûté sans cache. Le reste n'est là que pour dire d'où vient l'écart.
 */
export default function Consumption({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const [u, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState("");
  /**
   * Deux lectures indépendantes, et c'est voulu. La mesure locale est un fait
   * du disque ; le forfait est une question posée au réseau, qui peut rester
   * sans réponse. Les enchaîner ferait tomber la première avec la seconde.
   *
   * Le forfait vient du magasin partagé — le panneau latéral regarde déjà la
   * même chose, et une même chose ne se demande qu'une fois.
   */
  const plan = usePlan();

  useEffect(() => {
    void invoke<Usage>("usage_read", { projectId })
      .then(setUsage)
      .catch((e) => setError(String(e)));
  }, [projectId]);

  const t = u?.total;
  const inputAll = t ? t.input + t.cacheWrite + t.cacheRead : 0;
  const saved = t ? t.costUncached - t.cost : 0;

  // Le coût par fil, indexé pour que la colonne de droite n'ait qu'à joindre
  // sur l'identifiant. Elle décrit les fils, nous les chiffrons : deux
  // lectures, aucune ne refait le travail de l'autre.
  const costs: Record<string, Cost> = Object.fromEntries(
    (u?.bySession ?? []).map((s) => [
      s.name,
      { cost: s.cost, messages: s.messages },
    ])
  );

  return (
    <Modal
      title="Consommation"
      subtitle="Ce que l'outil a dépensé sur ce projet. On mesure la machine, jamais la personne."
      onClose={onClose}
      wide
      fill
    >
      <div {...cn("Split")}>
      <div {...cn("Consumption")}>
        <PlanSection plan={plan} />

        {/* Le trait dit que ce qui suit change de nature : au-dessus le
            compte du forfait, qui vaut pour tout le compte et se demande au
            réseau ; en dessous ce que ce projet a coûté, qui est un fait du
            disque. Les confondre serait la pire lecture possible. */}
        <div {...cn("split")} />

        {error && <p {...cn("hint")}>{error}</p>}

        {/* La première lecture parcourt les fichiers de session ; les
            suivantes reprennent où elles s'étaient arrêtées. */}
        {!u && !error && <p {...cn("hint")}>Lecture des sessions…</p>}

        {t && t.messages === 0 && (
          <p {...cn("hint")}>
            Aucune session pour ce projet. Ce n'est pas une panne : rien n'a
            encore été dépensé ici.
          </p>
        )}

        {u && t && t.messages > 0 && (
          <>
            {/* Le chiffre pour lequel cet écran existe. Le coût seul ne dit
                rien — c'est l'écart avec le même travail sans cache qui porte
                la thèse. */}
            <section {...cn("head")}>
              <div {...cn("figure")}>
                <span {...cn("cost")}>{money(t.cost)}</span>
                <span {...cn("since")}>
                  {t.messages.toLocaleString("fr-FR")} réponses ·{" "}
                  {u.sessions} session{u.sessions > 1 ? "s" : ""}
                </span>
              </div>
              <div {...cn("figure", "muted")}>
                <span {...cn("cost")}>{money(t.costUncached)}</span>
                <span {...cn("since")}>
                  sans cache · {money(saved)} évités
                </span>
              </div>
            </section>

            <section>
              <h3 {...cn("section")}>Entrée</h3>
              <div {...cn("rows")}>
                <div {...cn("row")}>
                  <span {...cn("label")}>fraîche</span>
                  <span {...cn("num")}>{tokens(t.input)}</span>
                  <span {...cn("num", "faint")}>{pct(t.input, inputAll)}</span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>écrite en cache</span>
                  <span {...cn("num")}>{tokens(t.cacheWrite)}</span>
                  <span {...cn("num", "faint")}>
                    {pct(t.cacheWrite, inputAll)}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>lue en cache</span>
                  <span {...cn("num")}>{tokens(t.cacheRead)}</span>
                  <span {...cn("num", "strong")}>
                    {pct(t.cacheRead, inputAll)}
                  </span>
                </div>
                <div {...cn("row")}>
                  <span {...cn("label")}>sortie</span>
                  <span {...cn("num")}>{tokens(t.output)}</span>
                  <span {...cn("num", "faint")}>—</span>
                </div>
              </div>
              <p {...cn("hint")}>
                Lire coûte dix fois moins qu'entrer du neuf. C'est cette part-là
                qui fait l'écart au-dessus.
              </p>
            </section>

            {/* Qui a demandé ces tokens. La ligne qui compte pour la thèse
                est `outil` : c'est la seule dépense que personne ne voit
                passer, puisqu'elle n'a pas d'interlocuteur. */}
            <section>
              <h3 {...cn("section")}>Qui a demandé</h3>
              <div {...cn("rows")}>
                {u.bySource.map((s) => (
                  <Row
                    key={s.name}
                    s={s}
                    of={t.cost}
                    note={SOURCES[s.name]}
                  />
                ))}
              </div>
              <p {...cn("hint")}>
                <b>conversation</b> — un échange, quelqu'un est en face.{" "}
                <b>exécution</b> — résolution de tâche, séance, question posée
                sur un log ; personne n'y répond. <b>outil</b> — les agents
                jetables : découpe, titrage, analyses. <b>terminal</b> — hors
                de cet outil.
              </p>
            </section>

            {u.byTool.length > 0 && (
              <section>
                <h3 {...cn("section")}>Tâches de fond</h3>
                <div {...cn("rows")}>
                  {u.byTool.map((s) => (
                    <Row key={s.name} s={s} of={t.cost} />
                  ))}
                </div>
              </section>
            )}

            <section>
              <h3 {...cn("section")}>Modèle</h3>
              <div {...cn("rows")}>
                {u.byModel.map((s) => (
                  <Row key={s.name} s={s} of={t.cost} />
                ))}
              </div>
            </section>

            {u.sidechains > 0 && (
              <p {...cn("hint")}>
                Dont {u.sidechains.toLocaleString("fr-FR")} réponses de
                sous-agents.
              </p>
            )}

            {/* On nomme ce qu'on ne sait pas tarifer plutôt que de l'estimer
                au tarif du voisin : un chiffre faux coûte plus cher qu'un
                chiffre manquant, parce qu'on ne sait pas qu'il est faux. */}
            {u.unpriced.length > 0 && (
              <p {...cn("hint")}>
                * Tarif inconnu, tokens comptés mais coût absent :{" "}
                {u.unpriced.join(", ")}.
              </p>
            )}
          </>
        )}
      </div>

      {/* À droite, les fils eux-mêmes. La colonne de gauche dit *combien* et
          *de quelle nature* ; celle-ci dit **lesquels** — et laisse aller voir.
          Sans elle, un total ne se vérifie pas : on lit un chiffre sans jamais
          pouvoir remonter à ce qui l'a produit. */}
      <SessionList projectId={projectId} costs={costs} />
      </div>
    </Modal>
  );
}
