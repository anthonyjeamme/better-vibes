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
 * into the thread — to fill in a gauge. So a thread nobody has opened since
 * installing shows no figure rather than a plausible one.
 */
export default function Threads({ projectId }: { projectId: string }) {
  const t = useT();
  const [list, setList] = useState<Conv[]>([]);
  const now = useNow();

  useEffect(() => {
    void invoke<Conv[]>("conversations_list", { projectId })
      .then((l) => setList(l.filter((c) => !c.kind && !c.pending)))
      .catch(() => setList([]));
    // Le montage suffit : on entre dans l'atelier, on regarde. Un fil ouvert
    // pendant qu'on lit cette colonne n'existe pas — l'autre mode a pris la
    // place de celle-ci.
  }, [projectId]);

  if (list.length === 0) return null;

  // Le plus chaud en tête. Un fil sans horodatage n'a jamais parlé ici : il
  // tombe en bas, ce qui est aussi son rang de coût.
  const rows = [...list].sort(
    (a, b) => (usageOf(b.id).at ?? 0) - (usageOf(a.id).at ?? 0)
  );

  return (
    <div {...cn(":panel", "Threads")}>
      <div {...cn(":panel-title")}>
        <Thermometer size={12} strokeWidth={1.75} />
        {t("threads.title")}
      </div>
      {rows.map((c) => (
        <Row key={c.id} conv={c} now={now} />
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
function Row({ conv, now }: { conv: Conv; now: number }) {
  const t = useT();
  const s = useAcpStream(conv.id);
  const { used = 0, at } = s.usage;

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
