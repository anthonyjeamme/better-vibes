import { memo, useEffect, useState, type ReactNode } from "react";
import { ArrowUpFromLine, Brain, Check, ShieldCheck, ChevronRight, ListChecks, PenLine, Copy, ExternalLink, FileDiff, FolderOpen, GitBranch, GitCommitHorizontal, Hammer, Layers, RotateCw, Smartphone, Terminal, TriangleAlert } from "lucide-react";
import { diffLines, patchLines, type Row } from "../lib/linediff";
import getClassName from "../lib/classname";
import { asked } from "../lib/commands";
import { baseName } from "../lib/path";
import Avatar from "./Avatar";
import CopyButton from "./CopyButton";
import { useContextMenu } from "./ContextMenu";
import { ipc } from "../ipc";
import Said from "./Said";
import { ShotConversation } from "./Shot";
import { invoke } from "@tauri-apps/api/core";
import { GIT_PUSHED, type Diff, type Entry } from "../store/agentStream";
import type { Plan } from "../agentIpc";
import { Markdown } from "./Markdown";
import ServiceWidget from "./ServiceWidget";
import PlanCard from "./PlanCard";
import { bottom } from "../store/bottom";
import { openConversation } from "../store/openConversation";
import styles from "./Stream.module.scss";
import { locale, translate, useLocale, useT } from "../i18n";
import { NAME, usePrefs } from "../store/prefs";
import { workingWord } from "../i18n/working";

const cn = getClassName(styles);

/** Ce qu'on dit à l'agent quand l'humain reprend un tour coupé. */
const RESUME_CUT =
  "Le tour précédent a été coupé avant la fin (l'application ou l'agent s'est arrêté). Reprends là où tu t'étais arrêté.";

type ToolEntry = Extract<Entry, { kind: "tool" }>;
/**
 * Un bloc à l'écran, et **le rang qui le désigne**.
 *
 * `at` est la position absolue de sa première entrée — celle que `dropped`
 * conserve quand le fil se fait couper la tête (`store/agentStream`). C'est la
 * seule chose ici qui ne bouge pas : l'indice dans le tableau affiché, lui,
 * recule d'un cran à chaque entrée retirée, et une clé bâtie dessus fait
 * remonter tout le transcrit à chaque jeton reçu — plis refermés, Markdown
 * reparsé, tour après tour.
 */
type Group =
  | { kind: "entry"; at: number; e: Entry }
  | { kind: "tools"; at: number; items: ToolEntry[] }
  | { kind: "plan"; at: number; tool: ToolEntry; answer: string | null };

/**
 * L'appel de l'outil `plan` de better-vibes, quel que soit le fournisseur.
 * Le titre reste regardé pour les transcrits écrits avant que l'outil MCP soit
 * porté à part (`mcp__better-vibes__plan`, la forme de Claude).
 */
const isPlan = (e: Entry): boolean =>
  e.kind === "tool" &&
  (e.mcp
    ? e.mcp.server === "better-vibes" && e.mcp.tool === "plan"
    : /better-vibes__plan$/.test(e.title));

/**
 * One turn: what you asked, and everything that followed until you spoke again.
 *
 * **Derived, never stored.** A user message opens a turn and everything after
 * it belongs to that turn — the transcript already holds the order, so the link
 * “this answer ↔ that request” costs no new field and no migration.
 *
 * The one trap is named in the entry type itself: a `steering` message is one
 * you sent **while** a turn was running. It doesn't open anything. Treating it
 * as a boundary would cut a turn in two and put the wrong request above the
 * second half — a redirection is not a new question.
 *
 * A transcript can also open in the middle: you reload, you resume a session,
 * and the first thing on screen is an answer to a question that came before.
 * That leading stretch gets a turn with no request rather than being attached
 * to the next one, which it has nothing to do with.
 */
interface Turn {
  /** The request that opened it. Empty for a transcript that starts mid-air. */
  ask: string;
  /** Le rang absolu de ce qui l'ouvre — sa clé, pour la même raison. */
  at: number;
  groups: Group[];
}

/** What opens a turn — the one place that decides it. */
const opensTurn = (e: Entry): string | null =>
  e.kind === "user" && !e.steering ? e.text : null;

/**
 * Your requests, in order.
 *
 * Exactly the turns `turns()` cuts out and no others, because it asks the same
 * question — so the n-th entry here is the n-th `[data-ask]` box on screen, and
 * jumping from a summary to the transcript needs nothing more than a rank.
 */
export function asksOf(entries: Entry[]): string[] {
  return entries.map(opensTurn).filter((a): a is string => a !== null);
}

function turns(groups: Group[]): Turn[] {
  const out: Turn[] = [];
  for (const g of groups) {
    const opens = g.kind === "entry" ? opensTurn(g.e) : null;
    if (opens !== null || out.length === 0) {
      out.push({ ask: opens ?? "", at: g.at, groups: [] });
    }
    out[out.length - 1].groups.push(g);
  }
  return out;
}

/** La première ligne utile d'un texte, nettoyée de son balisage, pour un repli. */
const firstLine = (text: string): string =>
  (text.split(/\r?\n/).find((l) => l.trim()) ?? "")
    .replace(/^#+\s*/, "")
    .replace(/[*_`]/g, "")
    .slice(0, 80);

/**
 * Folds consecutive tool calls into a single block.
 *
 * `from` est le rang absolu de la première entrée reçue : ce qu'on affiche est
 * toujours la fin d'un fil plus long, et c'est ce décalage qui rend les rangs
 * comparables d'un rendu au suivant.
 */
function group(entries: Entry[], from: number): Group[] {
  const out: Group[] = [];
  entries.forEach((e, i) => {
    const at = from + i;
    const last = out[out.length - 1];
    // **Un plan n'est pas un appel d'outil comme les autres** : c'est une
    // décision prise ensemble. Il sort du groupe repliable, et la réponse
    // qu'on lui a donnée — le message « Validé. … » qui suit — se range
    // dessous au lieu de s'afficher comme un message entier.
    if (isPlan(e)) {
      out.push({ kind: "plan", at, tool: e as ToolEntry, answer: null });
      return;
    }
    if (
      e.kind === "user" &&
      e.question &&
      last?.kind === "plan" &&
      last.answer === null
    ) {
      last.answer = e.text;
      return;
    }
    // A file change isn't tool noise: it's what you have to re-read. It leaves
    // the foldable group and lives for itself.
    if (e.kind === "tool" && e.diffs?.length) {
      out.push({ kind: "entry", at, e });
    } else if (e.kind === "tool") {
      if (last?.kind === "tools") last.items.push(e);
      else out.push({ kind: "tools", at, items: [e] });
    } else {
      out.push({ kind: "entry", at, e });
    }
  });
  return out;
}

/**
 * Rendering of the agent's transcript. Shared by the conversation and by a
 * task's detail — the same stream, seen from two places.
 */
/** `12s`, then `1m 04s`. Seconds stop being readable somewhere past a minute. */
function elapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * The line that says it's alive.
 *
 * The tools are already in the transcript above it; what they can't say is
 * that the turn is still alive between two of them. So it carries a word that
 * means nothing and a count of seconds. The word is the point: the silence
 * between two tool calls can last a minute, and a screen that shows nothing
 * during that minute is indistinguishable from a screen that has crashed.
 */
function Working({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  // Subscribed for its effect, not its value: `workingWord` reads the locale
  // itself, and this is what redraws the line when the language changes.
  useLocale();

  // One tick a second, and only while the line is on screen. It's the cheapest
  // possible clock, and it stops with the turn.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const seconds = since > 0 ? Math.max(0, Math.round((now - since) / 1000)) : 0;

  return (
    <div {...cn("working")}>
      <div {...cn("workingHead")}>
        <span {...cn("pulse")} />
        <span {...cn("workingWord")}>{workingWord(since, seconds)}…</span>
        {since > 0 && <span {...cn("workingTime")}>{elapsed(seconds)}</span>}
      </div>
    </div>
  );
}

/**
 * Who is speaking: the name if there is one, the generic word otherwise.
 *
 * A component rather than a call, because it has to subscribe: the name lives
 * in the preferences, it arrives after the first render, and it can change
 * while forty messages are on screen.
 */
function Speaker({ steering }: { steering: boolean }) {
  const name = usePrefs()[NAME] ?? "";
  const t = useT();
  if (!name) return <>{t(steering ? "stream.youMidTurn" : "stream.you")}</>;
  // Mid-turn still has to be said, and it's about the message, not the person:
  // it goes after the name rather than replacing it.
  return (
    <>
      {name}
      {steering && <span {...cn("midTurn")}>{t("stream.midTurn")}</span>}
    </>
  );
}

/**
 * A command you sent, on one line.
 *
 * It was a message like any other: your avatar, your name, a framed bubble —
 * for a word you didn't write to anyone. `/compact` isn't something you said,
 * it's a lever you pulled, and what it produced is already two lines below in
 * its own folded row. So the ask takes the same weight as that report: a
 * discreet line, the pair reading as one event instead of a bubble and an
 * afterthought.
 *
 * **The sentence is one string with a hole in it, not two halves glued
 * together.** French puts a verb where English puts a preposition, and only the
 * catalogue can know that (`i18n`, on `translate`). The `{command}` hole comes
 * back untouched — an unfilled placeholder is left as it came — which is what
 * lets us split on it and give what goes inside its own shape.
 */
function Asked({ name, arg }: { name: string; arg: string }) {
  const who = usePrefs()[NAME] ?? "";
  const t = useT();
  const [before, after] = t(who ? "stream.asked" : "stream.askedYou", {
    name: who,
  }).split("{command}");

  return (
    <div {...cn("ask")}>
      <Avatar size={14} />
      {before?.trim() && <span>{before.trim()}</span>}
      <b {...cn("askCommand")}>{name}</b>
      {/* What it was asked to do with, when there is such a thing: after the
          command, in the mono font, and the first thing to give way when the
          column narrows — the command must stay readable, its notes need not. */}
      {arg && <span {...cn("askArg")}>{arg}</span>}
      {after?.trim() && <span>{after.trim()}</span>}
    </div>
  );
}

/** Le fil, et de quelle conversation : ses images se cherchent depuis elle. */
export default function Stream({ conversation, ...rest }: { conversation?: string } & StreamProps) {
  return (
    <ShotConversation.Provider value={conversation}>
      <Thread {...rest} />
    </ShotConversation.Provider>
  );
}

type StreamProps = Parameters<typeof Thread>[0];

function Thread({
  entries,
  projectId,
  from = 0,
  live = false,
  since = 0,
  onResend,
  onRelaunch,
  ask,
}: {
  entries: Entry[];
  /**
   * **Le plan qui attend ta réponse, posé dans le fil.**
   *
   * Il vivait dans un encadré fixe au-dessus du champ : sur un petit écran, il
   * mangeait toute la hauteur et on ne voyait plus la conversation qu'il
   * venait conclure. Ici il prend la place de son appel — le dernier plan sans
   * réponse —, ouvert, avec ses boutons ; une fois répondu, il redevient la
   * ligne repliée qu'on connaît. Si l'appel n'est pas (encore) dans ce qu'on
   * affiche, il se pose à la fin du fil : il ne doit jamais manquer.
   */
  ask?: { title: string; plan: Plan; onAnswer: (text: string) => void };
  projectId: string;
  /**
   * Le rang absolu de `entries[0]` — `dropped` du flux, plus le début de la
   * tranche affichée quand on n'en montre qu'une.
   *
   * Absent pour un transcrit figé : rien n'en sortira par le haut, les rangs
   * sont déjà stables. C'est la seule information qui manque à un fil vivant
   * pour se redessiner sans se remonter (voir `Group`).
   */
  from?: number;
  /** A turn is in flight: that's what justifies the live line. */
  live?: boolean;
  /**
   * When the current turn started, for the elapsed count. `0` when nothing is
   * running — a historical transcript passes neither this nor `live`.
   */
  since?: number;
  /** Absent : un tour raté se lit, il ne se rejoue pas. */
  onResend?: (text: string) => void;
  /**
   * Rouvrir un tour sur un message déjà parvenu — sans rien renvoyer.
   *
   * Le jumeau de `onResend`, pour le cas opposé : là-bas le message manque et
   * on le retape, ici il est dans la mémoire de l'agent et c'est le tour qui
   * manque. Absent pour les mêmes raisons.
   */
  onRelaunch?: (text?: string) => void;
}) {
  const groups = group(entries, from);
  // Le plan vivant prend la place du dernier plan sans réponse.
  const waiting = ask
    ? groups.reduce<number>((at, g) => (g.kind === "plan" && g.answer === null ? g.at : at), -1)
    : -1;
  // Ce que le fil a vu partir : la réponse sans demander à git.
  const pushed = new Set(entries.flatMap((e) => (e.kind === "push" ? e.hashes : [])));

  return (
    <>
      {/* Each turn in its own box, carrying its request. It costs nothing to
          the layout — the section inherits the column's own gap, so the
          spacing is declared in one place — and it gives the transcript
          something it never had: a place to ask “where am I”. */}
      {turns(groups).map((turn) => (
        <section key={turn.at} {...cn("turn")} data-ask={turn.ask || undefined}>
          {turn.groups.map((g) =>
            g.kind === "tools" ? (
              <ToolGroup key={g.at} items={g.items} />
            ) : g.kind === "plan" && ask && g.at === waiting ? (
              <PlanAsk key={g.at} {...ask} />
            ) : g.kind === "plan" ? (
              <PlanLine key={g.at} tool={g.tool} answer={g.answer} />
            ) : g.e.kind === "commit" ? (
              <CommitLine
                key={g.at}
                e={g.e}
                projectId={projectId}
                known={pushed.has(g.e.hash)}
              />
            ) : g.e.kind === "push" ? (
              <PushLine key={g.at} e={g.e} />
            ) : (
              <EntryView
                key={g.at}
                e={g.e}
                projectId={projectId}
                onResend={onResend}
                onRelaunch={onRelaunch}
              />
            )
          )}
        </section>
      ))}
      {/* The tools are already listed above, so the line carries only what
          they can't say: that the turn is still alive between two of them. */}
      {ask && waiting < 0 && <PlanAsk {...ask} />}
      {live && !ask && <Working since={since} />}
    </>
  );
}

/**
 * Le plan à valider, dans le fil : la même ligne que `PlanLine`, mais ouverte
 * et vivante — choisir une option, valider, ou écrire dans le champ pour
 * corriger. L'agent est bloqué dessus : rien d'autre ne bouge tant qu'on n'a
 * pas répondu, d'où l'absence de la ligne « travaille… » en dessous.
 */
function PlanAsk({
  title,
  plan,
  onAnswer,
}: {
  title: string;
  plan: Plan;
  onAnswer: (text: string) => void;
}) {
  const t = useT();
  return (
    <div {...cn("planLine", "waiting", "planAsk")}>
      <div {...cn("planHead")}>
        <ListChecks size={12} strokeWidth={1.75} {...cn("planIcon")} />
        <span {...cn("planState")}>{t("stream.plan_waiting")}</span>
        <span {...cn("planTitle")}>{title}</span>
      </div>
      <div {...cn("planBody")}>
        <PlanCard title="" plan={plan} onAnswer={onAnswer} inline />
      </div>
    </div>
  );
}

/**
 * **Un plan, sur une ligne : ce qu'on a décidé, pas comment l'agent l'a appelé.**
 *
 * Replié par défaut — le plan a déjà été lu dans son encadré, au moment de
 * répondre. Déplié, c'est **ce même encadré** (`PlanCard`, sans réponse
 * possible) : les étapes, ce qu'il laisse, et sur chaque décision l'option
 * prise allumée. Une correction écrite à la main se lit en dessous.
 *
 * Le contenu est relu dans l'appel lui-même (`input`), seule trace du plan qui
 * survive au tour ; les options prises, dans la réponse que `PlanCard` a
 * composée (`- question → option`).
 */
function PlanLine({ tool, answer }: { tool: ToolEntry; answer: string | null }) {
  const t = useT();
  let raw: { title?: string; steps?: string[]; skip?: string[]; choices?: Plan["choices"] } = {};
  try {
    raw = JSON.parse(tool.input ?? "{}");
  } catch {
    // Coupé à l'écriture (`inputOf` borne la taille) : le titre suffit.
  }
  const title = raw.title || tool.brief || "";
  const plan: Plan = {
    steps: raw.steps ?? [],
    skip: raw.skip ?? [],
    choices: (raw.choices ?? []).filter((c) => c && Array.isArray(c.options)),
  };
  const ok =
    answer !== null &&
    [translate("planCard.validated"), "Validé.", "Approved."].some((w) =>
      answer.trimStart().startsWith(w)
    );
  const state = answer === null ? "waiting" : ok ? "validated" : "corrected";
  const lines = ok ? answer.split("\n").map((l) => l.trim()) : [];
  const picked = plan.choices.map((c) => {
    const line = lines.find((l) => l.startsWith(`- ${c.question} → `));
    return line ? c.options.indexOf(line.slice(c.question.length + 5)) : -1;
  });

  return (
    <details {...cn("planLine", { [state]: true })}>
      <summary>
        <ListChecks size={12} strokeWidth={1.75} {...cn("planIcon")} />
        <span {...cn("planState")}>{t(`stream.plan_${state}`)}</span>
        {state === "validated" && <Check size={12} strokeWidth={2.25} {...cn("planMark")} />}
        {state === "corrected" && <PenLine size={11} strokeWidth={2} {...cn("planMark")} />}
        <span {...cn("planTitle")}>{title}</span>
      </summary>
      <div {...cn("planBody")}>
        <PlanCard key={answer ?? ""} title="" plan={plan} picked={picked} inline />
        {state === "corrected" && (
          <>
            <div {...cn("planLabel")}>{t("planCard.correction")}</div>
            <Said text={answer!} className={cn("planAnswer").className} />
          </>
        )}
      </div>
    </details>
  );
}

/**
 * **Un commit, comme un plan : un évènement, pas un appel d'outil.** Même
 * encadré, en bleu. L'étiquette dit s'il est parti : ce que le fil a vu
 * pousser, sinon ce que git en dit — un push fait ailleurs compte aussi.
 */
function CommitLine({
  e,
  projectId,
  known,
}: {
  e: Extract<Entry, { kind: "commit" }>;
  projectId: string;
  known: boolean;
}) {
  const t = useT();
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (known) return;
    let live = true;
    const check = () =>
      void invoke<boolean[]>("git_pushed", { projectId, repo: e.repo, hashes: [e.hash] })
        .then(([p]) => live && setSeen(!!p))
        .catch(() => {});
    check();
    window.addEventListener(GIT_PUSHED, check);
    return () => {
      live = false;
      window.removeEventListener(GIT_PUSHED, check);
    };
  }, [known, projectId, e.repo, e.hash]);
  const pushed = known || seen;

  return (
    <div {...cn("event", { commit: true })} title={e.hash}>
      <GitCommitHorizontal size={13} strokeWidth={1.9} {...cn("eventIcon")} />
      <span {...cn("eventKind")}>{t("stream.commit")}</span>
      <code {...cn("eventHash")}>{e.hash.slice(0, 7)}</code>
      <span {...cn("eventTitle")}>{e.subject}</span>
      {e.repo && <span {...cn("eventMeta")}>{e.repo}</span>}
      {e.files > 0 && (
        <span {...cn("eventMeta")}>
          {t(e.files > 1 ? "stream.commitFiles" : "stream.commitFilesOne", { n: e.files })}
        </span>
      )}
      <span {...cn("eventState", { pushed })}>
        {t(pushed ? "stream.commitPushed" : "stream.commitLocal")}
      </span>
    </div>
  );
}

function PushLine({ e }: { e: Extract<Entry, { kind: "push" }> }) {
  const t = useT();
  return (
    <div {...cn("event", { commit: true })}>
      <ArrowUpFromLine size={13} strokeWidth={1.9} {...cn("eventIcon")} />
      <span {...cn("eventKind")}>{t("stream.push")}</span>
      <span {...cn("eventTitle")}>
        {t(e.hashes.length > 1 ? "stream.pushTo" : "stream.pushToOne", {
          upstream: e.upstream,
          n: e.hashes.length,
        })}
      </span>
      {e.repo && <span {...cn("eventMeta")}>{e.repo}</span>}
    </div>
  );
}

/**
 * Tools are noise until something goes wrong: folded by default, we only show
 * the last one.
 */
/**
 * What a call was about, on the row itself.
 *
 * **The line stays a line.** The detail sits after the title, in the mono font
 * so the eye reads it as a value rather than as prose, and it is the first
 * thing to give way when the column narrows — the title must stay readable, a
 * long path need not.
 *
 * Skipped when the title already carries it: “Read src/x.tsx · src/x.tsx” says
 * the same thing twice and makes the row harder to read, not easier.
 *
 * When the agent said what the call is for, that sentence is the row, and
 * nothing trails it: the detail would be the command it just translated.
 */
function ToolLine({ t }: { t: ToolEntry }) {
  const brief = !t.said && t.brief && !t.title.includes(t.brief) ? t.brief : "";
  return (
    <>
      <span {...cn("toolsName")}>{t.said || t.title}</span>
      {brief && <span {...cn("toolsBrief")}>{brief}</span>}
      <span {...cn("toolState", { state: t.status })}>{t.status}</span>
    </>
  );
}

/**
 * Tools are noise until something goes wrong: folded by default, we only show
 * the last one.
 *
 * Unfolded, each row can be opened in turn on **what it was called with** — the
 * arguments as they were sent, nothing summarised. A `<details>` rather than a
 * state of ours: one per row would be one hook per row, and the number of rows
 * changes with the turn (see `Chip`, and `scripts/check-hooks.mjs`).
 *
 * A row with nothing more to say stays a plain row: no chevron, no cursor, no
 * promise of a fold that opens on an empty box.
 */
function ToolGroupBase({ items }: { items: ToolEntry[] }) {
  const [open, setOpen] = useState(false);
  const last = items[items.length - 1];

  /**
   * Red for where it **ended**, not for everything it went through.
   *
   * It used to be `some(failed)`: one call missing its mark reddened the whole
   * group for good, even when the next one worked. But an agent trying a
   * command, getting it wrong and adapting is what working looks like — that's
   * a state, not an incident, and the frame is the loudest signal in the
   * transcript. Spent on the ordinary, it stops meaning anything on the day it
   * matters.
   *
   * Nothing is hidden for all that: every row keeps its own `FAILED`, which is
   * where that fact belongs. The frame answers a different question — “is this
   * still stuck?” — and only the last call can answer it. The same one the
   * folded head shows, so the two never contradict each other.
   */
  const failed = last.status === "failed";

  return (
    <div {...cn("tools", { failed })}>
      <button {...cn("toolsHead")} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
        <Hammer size={12} strokeWidth={1.75} />
        <span {...cn("toolsLast")}>
          {open ? translate("stream.tools") : last.said || last.title}
        </span>
        {items.length > 1 && <span {...cn("toolsCount")}>{items.length}</span>}
        {!open && (
          <span {...cn("toolState", { state: last.status })}>{last.status}</span>
        )}
      </button>

      {open && (
        <div {...cn("toolsList")}>
          {items.map((t, i) =>
            t.input ? (
              <details key={i} {...cn("toolsFold")}>
                <summary {...cn("toolsItem", "toolsOpenable")}>
                  <ToolLine t={t} />
                </summary>
                <pre {...cn("toolsInput")}>{t.input}</pre>
              </details>
            ) : (
              <div key={i} {...cn("toolsItem")}>
                <ToolLine t={t} />
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Le tableau est refait à chaque rendu, ses éléments non : on compare donc les
 * appels un à un plutôt que le contenant. Sans ce détour la mémoïsation ne
 * tiendrait jamais — un groupe d'outils est justement ce qui reste identique
 * pendant qu'un message se termine plus bas.
 */
const ToolGroup = memo(
  ToolGroupBase,
  (a, b) =>
    a.items.length === b.items.length && a.items.every((t, i) => t === b.items[i])
);

/** The three states, named once: a template key can't be checked. */
const COMPACT_STATE = {
  running: "stream.compactRunning",
  done: "stream.compactDone",
  failed: "stream.compactFailedState",
} as const;

/** Same three, said about a thread rather than about a memory. */
const FORK_STATE = {
  running: "stream.forkRunning",
  done: "stream.forkDone",
  failed: "stream.forkFailedState",
} as const;

/**
 * A message, with the one gesture you make on it: take it away.
 *
 * **Two ways in, one act.** A button at the bottom right, which is where the
 * eye lands when it finishes reading — and right-click, which is what anyone
 * tries first on a block of text they want. The same reasoning as `Select`:
 * two gestures, one answer.
 *
 * **The raw text, not what you see.** The transcript renders markdown — a table
 * becomes rules, a fenced block loses its fence — and what another agent reads
 * is the source. Copying the rendered form would hand over something nobody
 * wrote.
 *
 * The button shows on hover **of the message**, not of itself: aiming at an
 * invisible target isn't a gesture. It stays on keyboard focus too — an
 * affordance that only exists for the mouse doesn't exist for everyone.
 *
 * Ce qu'il fait — copier, dire que c'est fait, revenir — vit dans
 * `CopyButton` : un bloc de code demande exactement la même chose, et deux
 * copies de ce geste, c'est une de trop.
 */
function Message({
  className,
  text,
  children,
}: {
  className: string;
  text: string;
  children: ReactNode;
}) {
  const t = useT();

  // Le menu ne garde que sa part : proposer le geste là où la main va le
  // chercher. Ce qu'il déclenche est au même endroit que le bouton.
  const { open, portal } = useContextMenu([
    {
      label: t("common.copy"),
      icon: <Copy size={13} strokeWidth={1.75} />,
      onSelect: () => void navigator.clipboard.writeText(text),
    },
  ]);

  return (
    <div className={className} onContextMenu={open}>
      {children}
      <CopyButton text={text} className={cn("copy").className} />
      {portal}
    </div>
  );
}

function EntryViewBase({
  e,
  projectId,
  onResend,
  onRelaunch,
}: {
  e: Entry;
  projectId: string;
  /**
   * Renvoyer un message dont le tour n'a rien donné.
   *
   * Passé par l'appelant : le fil **affiche**, la conversation **agit**. Il
   * connaît sa clé de flux, le transcrit ne la connaît pas — et un transcrit
   * relu ailleurs (une tâche, une fiche) n'a personne à qui renvoyer.
   */
  onResend?: (text: string) => void;
  /** Rouvrir le tour manquant sur un message déjà parvenu. Voir `Stream`. */
  onRelaunch?: (text?: string) => void;
}) {
  if (e.kind === "tool") {
    return (
      <>
        {(e.diffs ?? []).map((d, i) => (
          <DiffView key={i} diff={d} projectId={projectId} />
        ))}
      </>
    );
  }

  if (e.kind === "service") {
    return <ServiceWidget projectId={projectId} serviceId={e.serviceId} />;
  }

  /**
   * A compaction, as a piece of work.
   *
   * Framed like the tool group, and that is the point: nobody spoke here, but
   * something *ran*. Putting it in the same family as the tools says which of
   * the two it is before a single word is read — the transcript alternates
   * speech and work, and this belongs to the second.
   *
   * **The sentence never changes, only the badge does.** A row whose text is
   * rewritten from “compacting…” to “compacted” is a row you re-read; a row
   * whose state flips on the right is one you glance at. Same reason the tool
   * group keeps its title and moves its status.
   *
   * The failure keeps the row rather than becoming an error: it isn't one — the
   * agent tries again, and it did on the day this was written. But it is the
   * state worth seeing, because nothing was freed and the context is still as
   * full as it was.
   */
  if (e.kind === "compact") {
    const row = (
      <>
        {e.state === "running" ? (
          <span {...cn("pulse")} />
        ) : (
          <Layers size={12} strokeWidth={1.75} />
        )}
        <span {...cn("compactTitle")}>{translate("stream.compactTitle")}</span>
        {/**
         * Personne ne l'a demandé.
         *
         * Sans cette pastille, un compactage automatique est indiscernable
         * d'un `/compact` tapé à la main : même ligne, même mots. Or c'est la
         * première question qu'on se pose en retrouvant la couture — « c'est
         * moi qui ai fait ça ? ». Le mot répond ; le survol dit sur quelle
         * règle, parce que « auto » seul laisse croire à une fatalité alors
         * que les deux seuils sont réglables, dans les réglages du projet.
         */}
        {e.auto && (
          <span
            {...cn("compactAuto")}
            title={translate(
              e.auto.why === "size" ? "stream.compactAutoSize" : "stream.compactAutoIdle",
              { n: e.auto.n.toLocaleString(locale()) }
            )}
          >
            {translate("stream.compactAuto")}
          </span>
        )}
        {/* What it said when it gave up — its words, not a category of ours. */}
        {e.reason && <span {...cn("compactWhy")}>{e.reason}</span>}
        <span {...cn("compactState")}>{translate(COMPACT_STATE[e.state])}</span>
      </>
    );

    // No summary — an automatic compaction hands none back — and the row is
    // just a row. Nothing to unfold, so nothing that looks like it could be.
    if (!e.summary?.trim()) {
      return <div {...cn("compact", { compact: e.state })}>{row}</div>;
    }

    return (
      <details {...cn("compactFold", { compact: e.state })}>
        <summary {...cn("compact", { compact: e.state })}>{row}</summary>
        <div {...cn("compactBody")}>
          <Markdown projectId={projectId}>{e.summary}</Markdown>
        </div>
      </details>
    );
  }

  /**
   * Une commande longue, à l'endroit du fil où elle a été lancée.
   *
   * Même forme que le fork juste en dessous, et pour la même raison : personne
   * n'a parlé, quelque chose tourne, et le retour est à un clic. La différence
   * est ce que le clic ouvre — un onglet de conversation là-bas, la sortie ici.
   *
   * **Elle reste après coup.** C'est ce qui la distingue du bandeau au-dessus
   * du champ de saisie : celui-ci se vide quand on a lu, celle-ci non. Six
   * messages plus tard, la question n'est plus « qu'est-ce qui tourne » mais
   * « qu'est-ce que j'avais lancé à ce moment-là », et c'est le transcrit qui
   * répond.
   */
  if (e.kind === "run") {
    return (
      <button
        {...cn("fork", { fork: e.state })}
        onClick={() => bottom.show(e.id, e.name)}
        title={translate("stream.runGo")}
      >
        {e.state === "running" ? (
          <span {...cn("pulse")} />
        ) : (
          <Terminal size={12} strokeWidth={1.75} />
        )}
        <span {...cn("forkTitle")}>{e.name}</span>
        <span {...cn("forkState")}>
          {e.state === "running"
            ? translate("stream.runRunning")
            : e.state === "done"
              ? translate("stream.runDone")
              : // Le code, quand il y en a un : « échec » seul n'apprend rien,
                // et c'est le nombre qu'on recopie dans une recherche.
                `${translate("stream.runFailedState")}${
                  e.code === undefined ? "" : ` · ${e.code}`
                }`}
        </span>
      </button>
    );
  }

  /**
   * Ce qui tourne à côté.
   *
   * **Une ligne, et une seule, pour tout un fil.** C'est la contrepartie du
   * fork : le travail part ailleurs pour que celui-ci reste lisible, donc ce
   * qui revient ici doit tenir en une ligne. Tout le reste — les outils, les
   * essais, le compte rendu — est dans l'onglet, à un clic.
   *
   * Même famille que le compactage : personne n'a parlé, quelque chose
   * *tourne*. Mais celle-ci **se clique**, et c'est ce qui la justifie. Un
   * travail lancé dans un endroit qu'on ne voit pas est un travail dont on
   * n'apprendra jamais la fin ; la ligne est le chemin du retour, et sans elle
   * le fork serait une fuite.
   *
   * L'état n'est pas l'avis du fork sur lui-même — il se croit toujours fini —
   * c'est celui de son fil : occupé, ou plus.
   */
  if (e.kind === "fork") {
    return (
      <button
        {...cn("fork", { fork: e.state })}
        onClick={() => openConversation(e.id)}
        title={translate("stream.forkGo")}
      >
        {e.state === "running" ? (
          <span {...cn("pulse")} />
        ) : (
          <GitBranch size={12} strokeWidth={1.75} />
        )}
        <span {...cn("forkTitle")}>{e.title}</span>
        {e.reason && <span {...cn("forkWhy")}>{e.reason}</span>}
        <span {...cn("forkState")}>{translate(FORK_STATE[e.state])}</span>
      </button>
    );
  }

  /**
   * Un tour qui a échoué — et ce qu'on peut en faire.
   *
   * **La phrase d'abord, le diagnostic ensuite.** Ce que l'agent renvoie est
   * écrit pour qui l'a programmé : `result_type=user last_content_type=n/a`
   * n'apprend rien à personne devant l'écran. Le fait utile est ailleurs, et
   * c'est nous qui l'avons — le tour n'a rien produit, le message n'a pas eu de
   * réponse.
   *
   * Le message brut reste dessous, en plus petit : filtrer n'est pas cacher, et
   * c'est lui qu'on recopiera dans un rapport de bug.
   *
   * **Et surtout, on peut renvoyer.** Le tour a échoué, ton message est dans le
   * fil, et le seul recours était de le retaper. Le bouton n'apparaît que
   * lorsque rien n'a été produit : après une demi-réponse, renvoyer referait le
   * travail déjà fait.
   */
  if (e.kind === "error") {
    const again = e.resend && onResend;
    /**
     * **Le message est arrivé, le tour manque, et la relance a renoncé.**
     *
     * Deux boutons pour deux gestes qui n'ont que l'icône en commun :
     * « renvoyer » redit ce qui s'est perdu, « reprendre » n'ajoute rien du
     * tout et rouvre simplement un tour sur ce que l'agent a déjà. Ce
     * bandeau-ci ne s'affiche qu'une fois les relances automatiques épuisées :
     * le geste qui restait à l'humain était de taper « Continue » à la main,
     * ce qui glisse une phrase de plus dans le fil pour ne rien dire.
     */
    const resume = (e.delivered || e.cutOff) && onRelaunch;
    return (
      <div {...cn("error", { actionable: !!again || !!resume })}>
        <TriangleAlert size={14} strokeWidth={1.75} />
        <div {...cn("errorBody")}>
          {/* Deux phrases pour deux faits opposés, et surtout pas la même :
              « ton message n'a pas eu de réponse » est faux quand il est
              arrivé, et le bouton qui va avec ferait un doublon. */}
          {(e.resend || e.delivered) && (
            <span {...cn("errorSaid")}>
              {translate(e.delivered ? "stream.turnDelivered" : "stream.turnEmpty")}
            </span>
          )}
          <span {...cn("errorRaw", { lone: !e.resend && !e.delivered })}>
            {e.text}
          </span>
        </div>
        {again && (
          <button
            {...cn("resend")}
            onClick={() => onResend(e.resend as string)}
            title={e.resend}
          >
            <RotateCw size={11} strokeWidth={2} />
            {translate("stream.resend")}
          </button>
        )}
        {resume && (
          <button
            {...cn("resend")}
            // Un tour coupé : on dit à l'agent de reprendre, sans que la
            // phrase s'affiche dans le fil (ce n'est pas l'humain qui parle).
            onClick={() => onRelaunch(e.cutOff ? RESUME_CUT : undefined)}
          >
            <RotateCw size={11} strokeWidth={2} />
            {translate("stream.relaunch")}
          </button>
        )}
      </div>
    );
  }

  if (e.kind === "confirmed") {
    return (
      <div {...cn("event")}>
        <ShieldCheck size={13} strokeWidth={1.9} {...cn("eventIcon")} />
        <span {...cn("eventKind")}>{translate("stream.confirmed")}</span>
        <span {...cn("eventTitle")}>{e.text}</span>
      </div>
    );
  }

  if (e.kind === "thought") {
    return (
      <details {...cn("thought")}>
        <summary>
          <Brain size={12} strokeWidth={1.75} />
          {translate("stream.thinking")}
        </summary>
        <div {...cn("thoughtBody")}>{e.text}</div>
      </details>
    );
  }

  if (e.kind === "user") {
    // An answer to a question is never a command, whatever it starts with:
    // the widget's choices are ours, and one of them could be a slash word.
    const command = e.question ? null : asked(e.text, e.command);
    if (command) return <Asked {...command} />;

    return (
      <Message
        className={cn("user", { steering: e.steering }).className}
        text={e.text}
      >
        <div {...cn("label")}>
          {/* Your face and your name, once you've given them. “You” was what
              we could say about someone we knew nothing of; a conversation
              with a named person reads as a conversation. */}
          <Avatar size={15} />
          <Speaker steering={!!e.steering} />
          {e.phone && (
            <Smartphone {...cn("phone")} size={11} strokeWidth={1.75} aria-label="depuis le téléphone" />
          )}
          {/* Reformulé par l'assistant vocal, pas tapé : dit ici, pas dans
              le texte (l'agent, lui, l'apprend par sa situation). */}
          {e.voice && <span {...cn("via")}>via assistant vocal</span>}
          {/* Pas la personne de ce poste : on dit qui, c'est elle qui a fait
              travailler l'agent. */}
          {e.by && <span {...cn("via")}>{e.by}</span>}
        </div>
        {/* The question asked disappears with its widget: without it, “the
            second one” on its own means nothing when you re-read. */}
        {e.question && <div {...cn("asked")}>{e.question}</div>}
        <Said text={e.text} className={cn("said").className} />
      </Message>
    );
  }

  /**
   * A command's result, folded onto one line.
   *
   * It isn't an answer: `/compact` rewrites the conversation, `/context`
   * describes its state. Rendered as an ordinary message, it made it look like
   * the agent was talking to you when it was rendering an account — and it took
   * a whole screen to do it.
   *
   * The title takes the first line of what it wrote: it's the one that knows
   * what it has just done, we don't summarise it in its place.
   */
  if (e.kind === "agent" && e.command) {
    const head = firstLine(e.text);
    return (
      <details {...cn("command")}>
        <summary>
          <Terminal size={12} strokeWidth={1.75} />
          <b>{e.command}</b>
          {head && <span>{head}</span>}
        </summary>
        <div {...cn("commandBody")}>
          <Markdown projectId={projectId}>{e.text}</Markdown>
        </div>
      </details>
    );
  }

  // Dessinés par `Stream`, qui sait ce que le fil a déjà poussé.
  if (e.kind === "commit" || e.kind === "push") return null;

  return <Answer text={e.text} projectId={projectId} />;
}

/** La réponse du tour — la seule chose que l'agent t'adresse. */
function Answer({ text, projectId }: { text: string; projectId: string }) {
  return (
    <Message className={cn("agent").className} text={text}>
      <Markdown projectId={projectId} images>{text}</Markdown>
    </Message>
  );
}

/**
 * Une entrée ne se redessine que si elle a changé.
 *
 * Le fil est rendu à chaque jeton, et jusqu'ici tout l'était avec lui : deux
 * cents messages repassaient par Markdown pour un mot ajouté au dernier. Or les
 * entrées du store sont **remplacées, pas modifiées** — celle qui reçoit le
 * jeton est un objet neuf, les autres sont les mêmes qu'avant — donc comparer
 * les références suffit, et c'est exactement ce que fait `memo`.
 *
 * Une condition, et c'est la seule : `onResend` doit être stable côté appelant.
 * Une lambda écrite dans le JSX serait une prop neuve à chaque rendu et rendrait
 * tout ceci sans effet.
 */
const EntryView = memo(EntryViewBase);

/**
 * A file change, as it is.
 *
 * Folded to three summary lines by default: on a long turn there are twenty,
 * and twenty unfolded diffs read no better than none. The count alone is enough
 * to decide whether you want to look.
 */
/**
 * The diffs already computed, for the life of the window.
 *
 * A transcript is re-rendered on every token and remounted on every tab switch.
 * Without this, the same comparison was redone from scratch each time — for a
 * result that cannot change, since it is derived from two frozen strings.
 */
const diffs = new Map<string, Row[]>();

function DiffViewBase({ diff, projectId }: { diff: Diff; projectId: string }) {
  const [open, setOpen] = useState(false);
  const t = useT();

  /**
   * Le fichier existe pour de vrai, et jusqu'ici le fil ne savait qu'en parler.
   *
   * Deux gestes, et aucun des deux n'est de notre ressort : le système choisit
   * avec quoi ouvrir, l'Explorateur montre où c'est. Le clic gauche déplie
   * déjà — c'est le clic droit qui n'avait rien.
   */
  const menu = useContextMenu([
    {
      label: t("stream.openFile"),
      icon: <ExternalLink size={13} strokeWidth={1.75} />,
      onSelect: () => void ipc.openFile(projectId, diff.path),
    },
    {
      label: t("stream.revealFile"),
      icon: <FolderOpen size={13} strokeWidth={1.75} />,
      onSelect: () => void ipc.revealFile(projectId, diff.path),
    },
  ]);

  /**
   * **Computed when the browser is idle, never during the render.**
   *
   * Reopening a project loads two hundred and fifty entries, up to fifty of
   * which carry a diff. Each one used to lay out its longest common
   * subsequence at mount — on the main thread, all at once, even though the
   * block is folded and nobody is looking. Landing on a conversation took half
   * a minute of stuttering, and nothing on screen explained why.
   *
   * `requestIdleCallback` spreads them over the frames that follow: the
   * transcript appears at once, and the counts fill in a beat later. That
   * order is the right one — you come back to a conversation to see where you
   * were, not to read a diff.
   */
  const key = `${diff.path}\u0000${diff.oldText}\u0000${diff.newText}\u0000${diff.patch ?? ""}`;
  const [rows, setRows] = useState<Row[] | null>(() => diffs.get(key) ?? null);

  useEffect(() => {
    if (rows) return;
    const compute = () => {
      // Un patch donné tel quel se lit ; sinon on compare l'avant et l'après.
      const found = diff.patch ? patchLines(diff.patch) : diffLines(diff.oldText, diff.newText);
      diffs.set(key, found);
      setRows(found);
    };
    // Opened, it's no longer background work: the person is waiting for it.
    if (open) {
      compute();
      return;
    }
    const idle = window.requestIdleCallback?.(compute, { timeout: 2000 });
    if (idle === undefined) {
      const t = window.setTimeout(compute, 0);
      return () => window.clearTimeout(t);
    }
    return () => window.cancelIdleCallback?.(idle);
  }, [key, rows, open, diff.oldText, diff.newText, diff.patch]);

  const added = (rows ?? []).filter((r) => r.op === "+").length;
  const removed = (rows ?? []).filter((r) => r.op === "-").length;
  const name = baseName(diff.path);

  return (
    <div {...cn("diff")}>
      <button
        {...cn("diffHead")}
        onClick={() => setOpen((v) => !v)}
        onContextMenu={menu.open}
      >
        <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
        <FileDiff size={12} strokeWidth={1.75} />
        <span {...cn("diffName")} title={diff.path}>
          {name}
        </span>
        {added > 0 && <span {...cn("plus")}>+{added}</span>}
        {removed > 0 && <span {...cn("minus")}>−{removed}</span>}
      </button>

      {open && rows && (
        <div {...cn("diffBody")}>
          {rows.map((r, i) => (
            <div key={i} {...cn("row", { add: r.op === "+", del: r.op === "-" })}>
              <span {...cn("sign")}>{r.op}</span>
              <span {...cn("code")}>{r.text || " "}</span>
            </div>
          ))}
        </div>
      )}
      {menu.portal}
    </div>
  );
}

/**
 * Sur son contenu, pas sur l'objet : un `tool_call_update` reconstruit ses
 * changements à chaque fois, et deux objets différents décrivent le même
 * fichier. Comparer les trois chaînes évite de relayer un rendu à un bloc qui
 * n'a rien appris — et c'est aussi ce dont dépend le tableau des lignes en
 * cache (`diffs`), qui n'a que ces trois-là pour clé.
 */
const DiffView = memo(
  DiffViewBase,
  (a, b) =>
    a.diff.path === b.diff.path &&
    a.diff.oldText === b.diff.oldText &&
    // Le projet ne change pas de la vie d'une fenêtre, mais l'oublier ici
    // serait un bloc qui garde pour toujours celui de son premier rendu.
    a.projectId === b.projectId &&
    a.diff.newText === b.diff.newText &&
    a.diff.patch === b.diff.patch
);
