import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Thermometer } from "lucide-react";
import { isCrew } from "../lib/crew";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { useAgentStream, usageOf } from "../store/agentStream";
import { FLOOR_DEFAULT } from "../store/compact";
import { COLD_TTL } from "../lib/compactRule";
import { providerName } from "../lib/providers";
import styles from "./Threads.module.scss";

const cn = getClassName(styles);

/**
 * The very hour the compaction rule obeys — same constant, not a second copy.
 *
 * The panel said “cold” while the sweep was still compacting those same
 * threads, because each side held its own sixty minutes. A number that decides
 * spending belongs in one place.
 */
const TTL = COLD_TTL;

/**
 * À partir d'où la barre passe au jaune : les quinze dernières minutes.
 *
 * Ce n'est pas une alerte, c'est une fenêtre d'action. Compacter demande un
 * tour, et un tour demande quelques minutes ; prévenir à la cinquante-neuvième
 * minute ne servirait qu'à constater.
 */
const SOON = TTL - 15 * 60 * 1000;

/** Ce que les réglages du projet décident du compactage automatique. */
interface Rule {
  /** Minutes de silence avant compactage. `0` = jamais. */
  idle: number;
  /** Poids au-delà duquel un fil se compacte tout seul. `0` = jamais. */
  size: number;
  /** En dessous de ce poids, le silence ne déclenche rien. */
  floor: number;
}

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
  /** `claude` ou `codex` : chez qui vit la session. */
  provider?: string;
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
  const [rule, setRule] = useState<Rule>({ idle: 0, size: 0, floor: FLOOR_DEFAULT });
  const now = useNow();

  // Relus avec l'horloge, comme le balayage : un seuil changé doit se voir sur
  // la barre tout de suite, sinon on le règle, rien ne bouge, et on croit qu'il
  // ne marche pas.
  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) =>
        setRule({
          idle: Number(s.compactIdle ?? 0) || 0,
          size: Number(s.compactSize ?? 0) || 0,
          floor: Number(s.compactFloor ?? 0) || FLOOR_DEFAULT,
        })
      )
      .catch(() => {});
  }, [projectId, now]);

  /**
   * Relu avec l'horloge, lui aussi — et pas seulement au montage.
   *
   * Les fils naissent dans une autre fenêtre : celle des conversations n'a aucun
   * moyen de prévenir celle-ci, il n'existe pas d'événement pour ça. Chargée une
   * fois, la liste restait donc celle de l'ouverture, et un fil créé après coup
   * n'apparaissait jamais. Les titres non plus ne bougeaient pas, alors qu'ils
   * sont écrits *après* la création, quand le moteur a de quoi nommer le fil.
   *
   * Un sondage plutôt qu'un canal : c'est un petit fichier, et surtout ça ne
   * peut pas désynchroniser. Un événement oublié sur un chemin de suppression
   * remettrait la colonne à mentir, sans que rien ne le signale.
   */
  useEffect(() => {
    void invoke<Conv[]>("conversations_list", { projectId })
      .then((l) => setList(l.filter((c) => !c.kind && !c.pending && !isCrew(c.id))))
      .catch(() => setList([]));
  }, [projectId, now]);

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
        <Row key={c.id} conv={c} now={now} disk={disk.get(c.id)} rule={rule} />
      ))}
    </div>
  );
}

/**
 * Une ligne par fil, et le crochet est ici plutôt que dans la boucle.
 *
 * `useAgentStream` est un abonnement : en appeler N depuis le parent romprait la
 * règle des crochets dès qu'un onglet s'ouvre. Un composant par ligne, c'est un
 * abonnement par ligne, et chacun se réveille pour son fil seulement.
 */
function Row({
  conv,
  now,
  disk,
  rule,
}: {
  conv: Conv;
  now: number;
  disk?: Weight;
  rule: Rule;
}) {
  const t = useT();
  const s = useAgentStream(conv.id);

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

  /**
   * **Borné aux deux bouts, et le haut n'est pas décoratif.**
   *
   * `now` n'avance qu'à la minute, alors que `at` saute dès qu'un tour se
   * termine : entre deux battements, l'horodatage du fil est *devant* l'horloge
   * du panneau. Le silence est alors négatif, et un `Math.max(0, …)` posé sur
   * le seul plancher laissait `left` dépasser l'heure — d'où le « 61 min »
   * annoncé sur une échéance qui en compte soixante.
   *
   * Rattraper en lisant `Date.now()` ici ne réglerait rien : la valeur servirait
   * à ce rendu, puis le suivant repartirait de l'état figé. C'est la borne qui
   * tient, pas la fraîcheur.
   */
  const left = at ? Math.min(TTL, Math.max(0, TTL - (now - at))) : 0;

  /**
   * **La barre monte avec le silence, elle ne descend pas avec le crédit.**
   *
   * Elle disait d'abord le temps restant : pleine pour un fil qu'on venait de
   * quitter, vide pour un fil froid. C'était l'envers de ce qu'un panneau doit
   * faire — la barre la plus voyante était posée sur la ligne dont il n'y avait
   * rien à faire, et celle qui allait coûter le prix d'écriture s'effaçait au
   * moment précis où il fallait la voir.
   *
   * Maintenant : vide = on vient d'y parler, plein = l'heure est écoulée. Le
   * remplissage suit le coût, et l'œil va où il y a quelque chose à faire.
   *
   * Un fil au travail est réchauffé à chaque appel : son silence est nul, sa
   * barre reste vide tant qu'il écrit.
   */
  const share = busy ? 0 : at ? (TTL - left) / TTL : 0;
  const cold = !busy && !!at && left === 0;
  /** Les dernières minutes avant l'échéance, celles où compacter vaut encore. */
  const soon = !busy && !!at && !cold && now - at >= SOON;

  /**
   * **Trois états, pas deux.** Un poids connu sans date, c'est le cas normal au
   * lendemain d'une mise à jour, et le confondre avec « jamais ouvert » ferait
   * mentir la seule colonne qu'on ait. Le poids survit aux redémarrages, la
   * température non : elle se rétablit au premier tour.
   */
  const dark = !busy && !at;

  /**
   * Le repère du compactage automatique, s'il y en a un pour **ce** fil.
   *
   * On ne le pose que quand la règle s'appliquera vraiment : le silence ne
   * déclenche rien sous le plancher de poids (`compact.ts`), et un trait posé
   * sur un fil de 69 000 promettrait une coupe qui n'arrivera jamais. Un repère
   * qui ment vaut moins que pas de repère.
   */
  const mark =
    rule.idle > 0 && rule.idle < 60 && used >= rule.floor
      ? rule.idle / 60
      : null;
  /** Assez gros pour être coupé au prochain passage, quoi que dise l'horloge. */
  const over = rule.size > 0 && used >= rule.size;

  /**
   * Le temps qu'il reste au chaud, en toutes lettres — et **rien quand il n'y a
   * rien à décompter**.
   *
   * La barre le dit déjà en surface ; le chiffre dit *combien*, et c'est ce qui
   * transforme un dégradé en fenêtre d'action : compacter demande un tour, et
   * un tour demande quelques minutes. « Encore vingt » et « encore trois » ne
   * se décident pas pareil, et la barre ne distingue pas les deux.
   *
   * Quatre cas où l'on n'affiche pas de compte, et ils ne se valent pas :
   *
   *   - **au travail** : chaque appel relance l'heure, donc le décompte repart
   *     de zéro à chaque tour. Un « 60 min » figé n'apprendrait rien, et
   *     clignoterait ;
   *   - **froid** : c'est un mot, pas un compte à rebours. « 0 min » se lirait
   *     comme un décompte qui continue, alors que l'échéance est passée et que
   *     le prix est déjà celui de l'écriture ;
   *   - **sans date** (`dark`) : le poids survit à un redémarrage, l'horloge
   *     non. On ne sait pas, on ne dit rien ;
   *   - **jamais ouvert** : le poids affiche déjà « — », et un décompte à côté
   *     contredirait l'infobulle qui dit n'avoir aucun chiffre.
   */
  const clock =
    !used || !at || busy
      ? ""
      : cold
        ? t("threads.cold")
        : t("threads.minutes", { m: Math.ceil(left / 60000) });

  const tip = !used
    ? t("threads.tipNever")
    : dark
      ? t("threads.tipDark", { n: used.toLocaleString(locale()) })
      : t(cold ? "threads.tipCold" : "threads.tipWarm", {
          n: used.toLocaleString(locale()),
          m: at ? Math.ceil(left / 60000) : 0,
        });

  return (
    <div
      {...cn("row", { cold })}
      title={
        over
          ? `${tip}\n\n${t("threads.tipOver")}`
          : mark !== null && !cold
            ? `${tip}\n\n${t("threads.tipRule", { m: rule.idle })}`
            : tip
      }
    >
      <span {...cn("label")}>
        {conv.title || t("threads.untitled")}
        {/* Chez qui vit le fil, quand on le sait : le poids et le cache ne
            se lisent pas pareil chez Claude et chez Codex. */}
        {disk?.provider && <small {...cn("provider")}> · {providerName(disk.provider)}</small>}
      </span>
      {/* La barre porte le silence, la valeur porte le poids : l'un se remplit
          en une heure, l'autre reste. Les mettre dans la même colonne aurait
          obligé à choisir lequel des deux disparaît. */}
      <span {...cn("bar", { dark })}>
        <span
          {...cn("fill", { soon, cold })}
          style={{ width: `${Math.round(share * 100)}%` }}
        />
        {/* Le trait est posé après le remplissage : il se lit aussi bien sur le
            plein que sur le vide, et on voit la barre arriver dessus. */}
        {mark !== null && (
          <span {...cn("mark")} style={{ left: `${Math.round(mark * 100)}%` }} />
        )}
      </span>
      {/* **Au bout de la barre, pas à côté du poids.** C'est la même chose
          qu'elle, lue en chiffres : le silence écoulé. Rangé près du poids, il
          se serait lu comme une propriété de celui-ci — or l'un se remplit en
          une heure et l'autre reste.

          La case est là même quand elle est vide : sans elle, la barre d'un
          fil au travail glisserait vers la droite et la colonne cesserait de
          s'aligner d'une ligne à l'autre. */}
      <span {...cn("time", { soon, cold })}>{clock}</span>
      <span {...cn("left", { over })}>{used ? short(used) : "—"}</span>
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
