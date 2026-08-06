import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Thermometer } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { useAcpStream, usageOf } from "../store/acpStream";
import styles from "./Threads.module.scss";

const cn = getClassName(styles);

/**
 * The prompt cache holds an hour, and **every call restarts it**.
 *
 * So a thread doesn't cool because the session is old; it cools because nobody
 * spoke to it. Sixty minutes is the extended TTL Claude Code asks for, and it
 * isn't ours to change.
 */
const TTL = 60 * 60 * 1000;

interface Conv {
  id: string;
  title: string;
  kind: string;
  pending: boolean;
}

/** Ce que le transcript sait d'un fil, lu par la fin. Voir `sessions.rs`. */
interface Weight {
  conversation: string;
  used: number;
  /** Millisecondes depuis l'époque. `0` quand la ligne n'était pas datée. */
  at: number;
}

/**
 * What each thread weighs, and how long it stays warm.
 *
 * **Situation, not score.** §4 refuses a permanent tally of what has been
 * spent, and this isn't one: it answers *what will my next message cost here*,
 * which is a state of the world like “the port is taken” — and one you can act
 * on, by writing in the warm thread rather than the cold one, or by compacting
 * before it turns.
 *
 * Two facts, measured on a real week: a call in a thread of a million tokens
 * costs ten times the same call in a thread of a hundred thousand, and the
 * first message sent to a cold thread rewrites all of it at **twenty times**
 * the warm price. Neither was visible anywhere. Both are decided by numbers
 * this panel now shows.
 *
 * **It reads, it never asks.** The agent only announces its occupancy during a
 * turn; querying one would mean running a turn, which costs tokens and writes
 * into the thread — to fill in a gauge. So the figures come from the transcript
 * on disk (`threads_weigh`), which Claude Code writes turn after turn and which
 * outlives our storage: development and the installed app don't share an
 * origin, and a reinstall starts blank. What was in `localStorage` was only
 * ever a copy that evaporated.
 */
export default function Threads({ projectId }: { projectId: string }) {
  const t = useT();
  const [list, setList] = useState<Conv[]>([]);
  const [disk, setDisk] = useState<Map<string, Weight>>(new Map());
  const now = useNow();

  useEffect(() => {
    void invoke<Conv[]>("conversations_list", { projectId })
      .then((l) => setList(l.filter((c) => !c.kind && !c.pending)))
      .catch(() => setList([]));
  }, [projectId]);

  /**
   * Relu à chaque minute, en même temps que l'horloge.
   *
   * On ne lit que la fin de chaque transcript, donc le coût ne dépend pas de la
   * taille des fils. Et c'est ce qui rend la colonne juste quand elle vient de
   * s'ouvrir : elle n'attend pas qu'un fil parle pour savoir ce qu'il pèse.
   */
  useEffect(() => {
    void invoke<Weight[]>("threads_weigh", { projectId })
      .then((w) => setDisk(new Map(w.map((x) => [x.conversation, x]))))
      .catch(() => {});
  }, [projectId, now]);

  if (list.length === 0) return null;

  // Le plus chaud en tête. Un fil sans horodatage n'a jamais parlé : il tombe
  // en bas, ce qui est aussi son rang de coût.
  const stamp = (id: string) =>
    Math.max(usageOf(id).at ?? 0, disk.get(id)?.at ?? 0);
  const rows = [...list].sort((a, b) => stamp(b.id) - stamp(a.id));

  return (
    <div {...cn(":panel", "Threads")}>
      <div {...cn(":panel-title")}>
        <Thermometer size={12} strokeWidth={1.75} />
        {t("threads.title")}
      </div>
      {rows.map((c) => (
        <Row key={c.id} conv={c} now={now} disk={disk.get(c.id)} />
      ))}
    </div>
  );
}

/**
 * Une ligne par fil, et le crochet est ici plutôt que dans la boucle.
 *
 * `useAcpStream` est un abonnement : en appeler N depuis le parent romprait la
 * règle des crochets dès qu'un onglet s'ouvre. Un composant par ligne, c'est un
 * abonnement par ligne, et chacun se réveille pour son fil seulement.
 */
function Row({
  conv,
  now,
  disk,
}: {
  conv: Conv;
  now: number;
  disk?: Weight;
}) {
  const t = useT();
  const s = useAcpStream(conv.id);

  /**
   * **Le plus récent des deux gagne, et ce n'est pas toujours le disque.**
   *
   * Le transcript est la source, mais il est écrit par le moteur *après* coup :
   * pendant qu'un tour se déroule, le flux en sait plus que le fichier. À
   * l'inverse, au premier affichage — colonne fraîchement ouverte, autre
   * origine, réinstallation — le flux ne sait rien et le fichier sait tout.
   * Comparer les horodatages tranche sans avoir à décider une bonne fois
   * laquelle des deux sources est la bonne : aucune ne l'est toujours.
   */
  const live = s.usage;
  const fresher = (live.at ?? 0) >= (disk?.at ?? 0);
  const used = (fresher ? live.used : disk?.used) || disk?.used || 0;
  const at = Math.max(live.at ?? 0, disk?.at ?? 0) || undefined;

  const busy = s.status === "busy";
  const left = at ? Math.max(0, TTL - (now - at)) : 0;
  // Un fil au travail est réchauffé à chaque appel : sa barre est pleine, et
  // elle ne descend pas pendant qu'il écrit.
  const share = busy ? 1 : at ? left / TTL : 0;
  const cold = !busy && !!at && left === 0;

  /**
   * **Trois états, pas deux.** Un poids connu sans date, c'est le cas normal au
   * lendemain d'une mise à jour, et le confondre avec « jamais ouvert » ferait
   * mentir la seule colonne qu'on ait. Le poids survit aux redémarrages, la
   * température non : elle se rétablit au premier tour.
   */
  const dark = !busy && !at;

  return (
    <div
      {...cn("row", { cold })}
      title={
        !used
          ? t("threads.tipNever")
          : dark
            ? t("threads.tipDark", { n: used.toLocaleString(locale()) })
            : t(cold ? "threads.tipCold" : "threads.tipWarm", {
                n: used.toLocaleString(locale()),
                m: at ? Math.ceil(left / 60000) : 0,
              })
      }
    >
      <span {...cn("label")}>{conv.title || t("threads.untitled")}</span>
      {/* La barre porte la température, la valeur porte le poids : l'une passe
          en une heure, l'autre reste. Les mettre dans la même colonne aurait
          obligé à choisir laquelle des deux disparaît. */}
      <span {...cn("bar", { dark })}>
        <span
          {...cn("fill", { busy })}
          style={{ width: `${Math.round(share * 100)}%` }}
        />
      </span>
      <span {...cn("left")}>{used ? short(used) : "—"}</span>
    </div>
  );
}

/**
 * Un poids en un coup d'œil : `329 k`, `1,2 M`.
 *
 * Le chiffre exact est dans l'infobulle. Ici on compare des ordres de grandeur
 * — un fil à 90 k et un fil à 900 k ne demandent pas la même chose — et six
 * chiffres alignés dans une colonne étroite ne se comparent pas, ils se lisent.
 */
function short(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)} k`;
  return `${(n / 1_000_000).toLocaleString(locale(), {
    maximumFractionDigits: 1,
  })} M`;
}

/**
 * L'heure qui tourne, une fois par minute.
 *
 * Plus fin serait du mouvement pour rien : la valeur affichée est en minutes,
 * et une barre qui glisse en continu dans une colonne qu'on ne regarde pas est
 * exactement le panneau agité que §4 refuse.
 */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}
