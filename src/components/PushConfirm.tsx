import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, Bot, ChevronRight, CircleDot, LoaderCircle, RotateCw, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, translate, useT } from "../i18n";
import Modal from "./Modal";
import type { Repo } from "./CommitConfirm";
import type { Commit, FileChange } from "../lib/git";
import { forgetPush, startPush, usePush } from "../store/pushes";
import styles from "./PushConfirm.module.scss";

const cn = getClassName(styles);

/**
 * Le fichier, plus ce que seul un push sait de lui : **combien de commits l'ont
 * touché**. C'est la colonne qui s'allume là où le travail est revenu.
 */
interface PendingFile extends FileChange {
  commits: number;
}
interface Tally {
  commits: number;
  files: number;
  insertions: number;
  deletions: number;
}
/**
 * One thing worth stopping for — from the checks (instant, a machine reading
 * the diff) or from the review (a model, after). `kind` says which: `review`
 * carries its sentence in `text`, the others are worded here.
 */
export interface Finding {
  level: "attention" | "note";
  kind: string;
  file: string;
  line: number | null;
  text: string;
}
interface Review {
  summary: string;
  findings: Finding[];
  error: string;
}
interface Pending {
  /** The exact commit that leaves. The push sends this one, not `HEAD`. */
  head: string;
  target: string;
  fresh: boolean;
  commits: Commit[];
  files: PendingFile[];
  tally: Tally;
  touches: Record<string, string[]>;
  checks: Finding[];
}
/** How a push ended. A refusal is an outcome: each one is answered differently. */
export interface Pushed {
  status: "pushed" | "moved" | "behind" | "failed";
  message: string;
  target: string;
  hashes: string[];
}

/** A finding in the screen's language. The checks are words we own; the
 *  review's sentence is the model's. */
export function findingText(f: Finding): string {
  if (f.kind === "review") return f.text;
  const key = `push.check.${f.kind}`;
  const said = translate(key, { text: f.text });
  return said === key ? f.text : said;
}

/** `src/a.ts:12`, or nothing when the finding points at no file. */
export const findingWhere = (f: Finding) =>
  f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : "";
interface Chantier {
  label: string;
  detail: string;
  hashes: string[];
}
interface Analysis {
  headline: string;
  chantiers: Chantier[];
  error: string;
}

/** What is designated, on one side or the other. Never both at once. */
type Picked = { kind: "commit" | "file"; id: string } | null;

/**
 * Les milliers, dans la langue qu'on lit.
 *
 * C'était figé en `fr-FR` : un écran anglais affichait « 1 234 » — l'espace
 * insécable française — au milieu de ses propres phrases. Rien ne cassait, ça
 * se lisait juste comme un autre logiciel.
 */
const n = (v: number) => v.toLocaleString(locale() === "fr" ? "fr-FR" : "en-US");

/**
 * Le singulier, faute de mécanisme de pluriel dans le catalogue.
 *
 * Deux clés et la bonne au moment de lire, plutôt qu'une phrase recollée à
 * partir de morceaux : « 1 commits » se remarque, et une forme unique
 * l'imposerait dans les deux langues. Le catalogue n'assemble jamais — voir
 * `i18n/index.ts`.
 */
const plural = (key: string, count: number) =>
  translate(count > 1 ? key : `${key}One`, { count: n(count) });

/** The folder truncates, the file name always stays readable in full. */
function Path({ path }: { path: string }) {
  const cut = path.lastIndexOf("/");
  return (
    <span {...cn("path")}>
      {cut > 0 && <span {...cn("dir")}>{path.slice(0, cut + 1)}</span>}
      <span {...cn("file")}>{path.slice(cut + 1)}</span>
    </span>
  );
}

/**
 * What takes off, before it takes off.
 *
 * A push is a release: it triggers CI, notifies people, deploys. We don't do
 * it without having seen what it holds.
 *
 * Two distinct loads: **the facts are free and instant, the analysis is
 * generated and arrives after.** The screen is complete and decidable without
 * it. No number shown here comes from a model.
 *
 * The two columns aren't two lists side by side: they carry **the same
 * relation, read both ways**. Point at a commit and its files come out; point
 * at a file and its commits and pieces of work come out.
 */
export default function PushConfirm({
  repo,
  projectId,
  request,
  onClose,
  onPushed,
  onRefused,
  onDecline,
}: {
  repo: Repo;
  projectId: string;
  /** Present when an agent asked for this push (`push` tool): it waits for the
   *  answer, so the screen offers a way to say no — not only to close. */
  request?: { why: string };
  onClose: () => void;
  /** Called at the real end of the push — the screen is long closed by then. */
  onPushed: (done: Pushed) => void;
  /** The push ended without leaving: refused by the remote, or git failed.
   *  `lines` is what git wrote, for whoever has to understand why. */
  onRefused?: (done: Pushed | null, error: string | null, lines: string[]) => void;
  /** What the human saw, handed back to the agent so it can fix it. */
  onDecline?: (findings: Finding[]) => void;
}) {
  // `useT` et pas `translate` seul : c'est l'abonnement qui redessine l'écran
  // quand la langue change. Son jumeau `PullConfirm` le fait déjà.
  const t = useT();
  const [pending, setPending] = useState<Pending | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [waited, setWaited] = useState(false);
  const [picked, setPicked] = useState<Picked>(null);
  // A set, not an accordion: several pieces of work can stay open.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const [review, setReview] = useState<Review | null>(null);
  /**
   * Le projet veut-il une relecture ? `null` tant qu'on ne sait pas : ni
   * l'analyse ni la relecture ne partent avant — un réglage « non » qui
   * arrive après un appel lancé n'économiserait rien.
   */
  const [reviewOn, setReviewOn] = useState<boolean | null>(null);
  useEffect(() => {
    void invoke<Record<string, string>>("settings_read", { projectId })
      .then((s) => setReviewOn(s.pushReview !== "off"))
      .catch(() => setReviewOn(true));
  }, [projectId]);
  // The push lives outside this screen (`store/pushes`): it closes at the
  // click, and reopening it shows where the push is, or why it didn't leave.
  const live = usePush(projectId, repo.path);
  const pushing = live?.state === "running";
  // Said beside the button, not as an error: a refusal is an outcome.
  const refused = live?.state === "refused" ? live : null;

  const read = useCallback(() => {
    invoke<Pending>("git_pending", { projectId, repo: repo.path })
      .then(setPending)
      .catch((e) => setError(String(e)));
  }, [projectId, repo.path]);

  useEffect(read, [read]);

  // One analysis at a time. In dev, React mounts components twice: without this
  // guard, every opening fired **two** concurrent analyses, both of which
  // missed the cache since neither had written yet.
  const inFlight = useRef(false);

  const analyze = useCallback(() => {
    if (inFlight.current) return;
    inFlight.current = true;
    setAnalysis(null);
    invoke<Analysis>("git_pending_analysis", { projectId, repo: repo.path })
      .then(setAnalysis)
      .catch((e) =>
        setAnalysis({ headline: "", chantiers: [], error: String(e) })
      )
      .finally(() => {
        inFlight.current = false;
      });
  }, [projectId, repo.path]);

  useEffect(() => {
    if (reviewOn) analyze();
  }, [analyze, reviewOn]);

  // The second look. Same guard as the grouping, and the same rule: the screen
  // never waits for it — the button is there from the first second.
  const reviewing = useRef(false);
  const lang = locale();
  const reread = useCallback(() => {
    if (reviewing.current) return;
    reviewing.current = true;
    setReview(null);
    invoke<Review>("git_pending_review", { projectId, repo: repo.path, lang })
      .then(setReview)
      .catch((e) => setReview({ summary: "", findings: [], error: String(e) }))
      .finally(() => {
        reviewing.current = false;
      });
  }, [projectId, repo.path, lang]);

  useEffect(() => {
    if (reviewOn) reread();
  }, [reread, reviewOn]);

  // The checks first — they're facts —, then the model's remarks.
  const findings = useMemo<Finding[]>(
    () => [...(pending?.checks ?? []), ...(review?.findings ?? [])],
    [pending, review]
  );

  // La langue courante, prise pendant le rendu. `useT` fait déjà redessiner à
  // chaque changement ; ce qu'il ne fait pas, c'est invalider un `useMemo` —
  // `translate` garde la même référence. Sans cette dépendance, le libellé de
  // repli restait dans l'ancienne langue jusqu'au prochain chargement. (`lang`
  // est pris plus haut : la relecture en dépend aussi.)

  // With no analysis — not there yet, or broken — the commits stay grouped in a
  // single block. We never lose the list.
  const groups = useMemo<Chantier[]>(() => {
    if (analysis?.chantiers.length) return analysis.chantiers;
    if (!pending?.commits.length) return [];
    return [
      {
        label: translate("push.contents"),
        detail: "",
        hashes: pending.commits.map((c) => c.hash),
      },
    ];
  }, [analysis, pending, lang]);

  // A single group has nothing to hide: it opens.
  useEffect(() => {
    if (groups.length === 1) setOpen(new Set([groups[0].label]));
  }, [groups]);

  const byHash = useMemo(() => {
    const m = new Map<string, Commit>();
    pending?.commits.forEach((c) => m.set(c.hash, c));
    return m;
  }, [pending]);

  const widest = useMemo(
    () => Math.max(1, ...(pending?.files ?? []).map((f) => f.added + f.deleted)),
    [pending]
  );

  // Commit designated → its files.
  const touchedFiles = useMemo(
    () =>
      picked?.kind === "commit"
        ? new Set(pending?.touches[picked.id] ?? [])
        : null,
    [picked, pending]
  );

  // File designated → its commits. The same table, read backwards.
  const concernedCommits = useMemo(() => {
    if (picked?.kind !== "file" || !pending) return null;
    const out = new Set<string>();
    for (const [hash, paths] of Object.entries(pending.touches)) {
      if (paths.includes(picked.id)) out.add(hash);
    }
    return out;
  }, [picked, pending]);

  // Designating a file opens the pieces of work concerning it: highlighting
  // what you can't see would serve no purpose.
  useEffect(() => {
    if (!concernedCommits) return;
    setOpen((prev) => {
      const next = new Set(prev);
      groups.forEach((g) => {
        if (g.hashes.some((h) => concernedCommits.has(h))) next.add(g.label);
      });
      return next;
    });
  }, [concernedCommits, groups]);

  const toggle = (label: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(label)) next.add(label);
      return next;
    });

  const pick = (kind: "commit" | "file", id: string) =>
    setPicked((p) => (p?.kind === kind && p.id === id ? null : { kind, id }));

  // `head`: what was shown. If the branch moved since, nothing leaves.
  const push = () => {
    if (!pending) return;
    setError(null);
    startPush(projectId, repo.path, pending.head, (done, err, lines) => {
      if (done?.status === "pushed") onPushed(done);
      else onRefused?.(done, err, lines);
    });
    onClose();
  };

  // A refusal read is a refusal settled: the panel stops showing it.
  const close = () => {
    forgetPush(projectId, repo.path);
    onClose();
  };

  // `git_pending` only does git: it comes back in a few tens of milliseconds.
  // Announcing “reading” for that is a flicker, not information — and the modal
  // would jump in size right after. So we wait until we have the facts to open
  // it, with a safety net at 400 ms if the repository really is slow.
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 400);
    return () => clearTimeout(t);
  }, []);

  // Same reasoning for the grouping: when it comes out of the cache, the answer
  // arrives in a few milliseconds. Announcing “grouping” before we know would
  // give a flicker on every opening — and make it look like the cache didn't
  // work.
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 300);
    return () => clearTimeout(t);
  }, []);

  if (!pending && !error && !slow) return null;

  // `sum` et non `t` : `t` est le traducteur dans cette portée, comme partout
  // ailleurs dans l'application.
  const sum = pending?.tally;
  // Two columns only when there's enough to fill them: “nothing to push” doesn't
  // need nine hundred pixels.
  const big = !!pending && pending.commits.length > 0;

  return (
    <Modal
      title={t("push.title", { repo: repo.name })}
      subtitle={
        pending?.target
          ? t(pending.fresh ? "push.toFresh" : "push.to", {
              branch: repo.branch,
              target: pending.target,
            })
          : t("push.subtitle", { branch: repo.branch })
      }
      onClose={close}
      wide={big}
      fill={big}
    >
      <div {...cn("PushConfirm")}>
        {error && (
          <div {...cn("error")}>
            <TriangleAlert size={13} strokeWidth={1.75} />
            <span>{error}</span>
          </div>
        )}

        {!pending && <p {...cn("meta")}>{t("push.reading")}</p>}

        {request && (
          <p {...cn("request")}>
            <Bot size={13} strokeWidth={1.75} />
            <span>
              {request.why
                ? t("push.requestedWhy", { why: request.why })
                : t("push.requested")}
            </span>
          </p>
        )}

        {pending && pending.commits.length === 0 && (
          <p {...cn("meta")}>{t("push.nothing")}</p>
        )}

        {pending && sum && pending.commits.length > 0 && (
          <>
            {/* The size first: it's the one thing we always read. */}
            <div {...cn("tally")}>
              <span {...cn("tag")}>{plural("push.commitCount", sum.commits)}</span>
              <span {...cn("tag")}>{plural("push.fileCount", sum.files)}</span>
              <span {...cn("tag", "plus")}>+{n(sum.insertions)}</span>
              <span {...cn("tag", "minus")}>−{n(sum.deletions)}</span>
            </div>

            {/* The second look, above what it is about. It informs and never
                holds the button: “push anyway” is always one click away. */}
            <div {...cn("review")}>
              <h3 {...cn("colhead")}>
                {t("push.review")}
                {!review && reviewOn !== false && (
                  <span {...cn("scope")}>{t("push.reviewing")}</span>
                )}
              </h3>
              {reviewOn === false && (
                <p {...cn("pendingLine")}>{t("push.reviewOff")}</p>
              )}
              {review?.summary && (
                <p {...cn("summary")}>{review.summary}</p>
              )}
              {review?.error && (
                <p {...cn("failed")}>
                  <TriangleAlert size={12} strokeWidth={1.75} />
                  {t("push.reviewFailed", { error: review.error })}
                  <button {...cn("retry")} onClick={reread}>
                    <RotateCw size={11} strokeWidth={2} />
                    {t("push.retry")}
                  </button>
                </p>
              )}
              {review && !review.error && findings.length === 0 && (
                <p {...cn("pendingLine")}>{t("push.clean")}</p>
              )}
              {findings.length > 0 && (
                <div {...cn("findings")}>
                  {findings.map((f, i) => (
                    <button
                      key={`${f.kind}:${f.file}:${f.line}:${i}`}
                      {...cn("finding", f.level, {
                        picked: picked?.kind === "file" && picked.id === f.file,
                      })}
                      // Pointing at the file lights up its commits, like a
                      // click in the files column.
                      onClick={() => f.file && pick("file", f.file)}
                      title={f.kind === "review" ? t("push.byReview") : t("push.byCheck")}
                    >
                      {f.level === "attention" ? (
                        <TriangleAlert size={12} strokeWidth={1.75} />
                      ) : (
                        <CircleDot size={12} strokeWidth={1.75} />
                      )}
                      <span {...cn("ftext")}>{findingText(f)}</span>
                      {f.file && <span {...cn("where")}>{findingWhere(f)}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Two areas that each scroll on their own: unfolding a piece of
                work never moves what you were reading beside it. */}
            <div {...cn("columns")}>
              <div {...cn("left")}>
                {!analysis && waited && reviewOn !== false && (
                  <p {...cn("pendingLine")}>{t("push.grouping")}</p>
                )}

                {analysis?.error && (
                  <p {...cn("failed")}>
                    <TriangleAlert size={12} strokeWidth={1.75} />
                    {t("push.analysisFailed", { error: analysis.error })}
                    <button {...cn("retry")} onClick={analyze}>
                      <RotateCw size={11} strokeWidth={2} />
                      {t("push.retry")}
                    </button>
                  </p>
                )}

                {analysis?.headline && (
                  <p {...cn("headline")}>{analysis.headline}</p>
                )}

                <h3 {...cn("colhead")}>
                  {t("push.commits")}
                  {concernedCommits && (
                    <span {...cn("scope")}>
                      {t("push.outOf", { picked: n(concernedCommits.size), total: n(pending.commits.length) })}
                    </span>
                  )}
                </h3>

                {/* The grouping is the index of the commits, not a text beside
                    them: you unfold a piece of work to see what it holds. */}
                <div {...cn("chantiers")}>
                  {groups.map((c) => {
                    const isOpen = open.has(c.label);
                    const off =
                      !!concernedCommits &&
                      !c.hashes.some((h) => concernedCommits.has(h));
                    return (
                      <div key={c.label} {...cn("group", { dim: off })}>
                        <button
                          {...cn("chantier")}
                          onClick={() => toggle(c.label)}
                        >
                          <ChevronRight
                            size={12}
                            strokeWidth={2}
                            {...cn("chevron", { open: isOpen })}
                          />
                          <span {...cn("label")}>{c.label}</span>
                          <span {...cn("detail")}>{c.detail}</span>
                          <span {...cn("count")}>{n(c.hashes.length)}</span>
                        </button>

                        {isOpen && (
                          <div {...cn("commits")}>
                            {c.hashes.map((h) => (
                              <button
                                key={h}
                                {...cn("commit", {
                                  picked:
                                    picked?.kind === "commit" &&
                                    picked.id === h,
                                  dim:
                                    !!concernedCommits &&
                                    !concernedCommits.has(h),
                                })}
                                onClick={() => pick("commit", h)}
                              >
                                <span {...cn(":pill")}>{h}</span>
                                <span {...cn("subject")}>
                                  {byHash.get(h)?.subject}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {pending.files.length > 0 && (
                <div {...cn("right")}>
                  <h3 {...cn("colhead")}>
                    {t("push.files")}
                    {touchedFiles && (
                      <span {...cn("scope")}>
                        {t("push.outOf", { picked: n(touchedFiles.size), total: n(pending.files.length) })}
                      </span>
                    )}
                  </h3>
                  <div {...cn("files")}>
                    {pending.files.map((f) => {
                      const vol = f.added + f.deleted;
                      return (
                        <button
                          key={f.path}
                          {...cn("row", {
                            dim: !!touchedFiles && !touchedFiles.has(f.path),
                            picked:
                              picked?.kind === "file" && picked.id === f.path,
                          })}
                          onClick={() => pick("file", f.path)}
                          title={t(
                            f.commits > 1 ? "push.touchedBy" : "push.touchedByOne",
                            { count: n(f.commits), path: f.path }
                          )}
                        >
                          <Path path={f.path} />
                          {f.binary ? (
                            <span {...cn("bin")}>{t("push.binary")}</span>
                          ) : (
                            <>
                              <span {...cn("added")}>
                                {f.added ? `+${n(f.added)}` : ""}
                              </span>
                              <span {...cn("deleted")}>
                                {f.deleted ? `−${n(f.deleted)}` : ""}
                              </span>
                              <span {...cn("bar")}>
                                <span
                                  {...cn("barAdded")}
                                  style={{ flexGrow: (f.added / widest) * 100 }}
                                />
                                <span
                                  {...cn("barDeleted")}
                                  style={{
                                    flexGrow: (f.deleted / widest) * 100,
                                  }}
                                />
                                <span
                                  style={{ flexGrow: (1 - vol / widest) * 100 }}
                                />
                              </span>
                            </>
                          )}
                          {/* A file touched only once is the ordinary case and
                              says nothing: we only show the repeats. So the
                              column only lights up where the work came back. */}
                          <span {...cn("touchCount")}>
                            {f.commits > 1 ? f.commits : ""}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Way out on the left, action on the right: the irreversible thing
                is at the end of the gesture, not on the way. */}
            {pushing && (
              <p {...cn("progress")}>
                <LoaderCircle size={13} strokeWidth={1.75} {...cn("spin")} />
                <span>{live?.lines[live.lines.length - 1] ?? t("push.pushing")}</span>
              </p>
            )}

            {refused && (
              <div {...cn("error")}>
                <TriangleAlert size={13} strokeWidth={1.75} />
                <span>
                  {refused.error
                    ? t("push.failed", { error: refused.error })
                    : refused.outcome?.status === "moved"
                      ? t("push.moved")
                      : refused.outcome?.status === "behind"
                        ? t("push.behind", { target: refused.outcome.target })
                        : t("push.failed", { error: refused.outcome?.message ?? "" })}
                </span>
              </div>
            )}

            <div {...cn("actions")}>
              <button {...cn(":btn", ":ghost")} onClick={close}>
                {request ? t("push.later") : t("common.cancel")}
              </button>
              {request && onDecline && (
                <button
                  {...cn(":btn", ":ghost", "decline")}
                  disabled={pushing}
                  onClick={() => onDecline(findings)}
                >
                  {t("push.decline")}
                </button>
              )}
              <button
                {...cn(":btn", ":primary")}
                disabled={pushing}
                onClick={push}
              >
                <ArrowUp size={13} strokeWidth={2} />
                {pushing
                  ? t("push.pushing")
                  : review || reviewOn === false
                    ? t("push.push")
                    : t("push.pushNow")}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
