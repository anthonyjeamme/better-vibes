import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, ChevronRight, RotateCw, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, translate, useT } from "../i18n";
import Modal from "./Modal";
import type { Repo } from "./CommitConfirm";
import type { Commit, FileChange } from "../lib/git";
import { GIT_PUSHED } from "../store/acpStream";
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
interface Pending {
  commits: Commit[];
  files: PendingFile[];
  tally: Tally;
  touches: Record<string, string[]>;
}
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
  onClose,
  onPushed,
}: {
  repo: Repo;
  projectId: string;
  onClose: () => void;
  onPushed: () => void;
}) {
  // `useT` et pas `translate` seul : c'est l'abonnement qui redessine l'écran
  // quand la langue change. Son jumeau `PullConfirm` le fait déjà.
  const t = useT();
  const [pending, setPending] = useState<Pending | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  const [slow, setSlow] = useState(false);
  const [waited, setWaited] = useState(false);
  const [picked, setPicked] = useState<Picked>(null);
  // A set, not an accordion: several pieces of work can stay open.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    invoke<Pending>("git_pending", { projectId, repo: repo.path })
      .then(setPending)
      .catch((e) => setError(String(e)));
  }, [projectId, repo.path]);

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

  useEffect(analyze, [analyze]);

  // La langue courante, prise pendant le rendu. `useT` fait déjà redessiner à
  // chaque changement ; ce qu'il ne fait pas, c'est invalider un `useMemo` —
  // `translate` garde la même référence. Sans cette dépendance, le libellé de
  // repli restait dans l'ancienne langue jusqu'au prochain chargement.
  const lang = locale();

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

  const push = async () => {
    setPushing(true);
    setError(null);
    try {
      await invoke("git_push", { projectId, repo: repo.path });
      window.dispatchEvent(new Event(GIT_PUSHED));
      onPushed();
    } catch (e) {
      setError(String(e));
      setPushing(false);
    }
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
      subtitle={t("push.subtitle", { branch: repo.branch })}
      onClose={onClose}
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

            {/* Two areas that each scroll on their own: unfolding a piece of
                work never moves what you were reading beside it. */}
            <div {...cn("columns")}>
              <div {...cn("left")}>
                {!analysis && waited && (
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
            <div {...cn("actions")}>
              <button {...cn(":btn", ":ghost")} onClick={onClose}>
                {t("common.cancel")}
              </button>
              <button
                {...cn(":btn", ":primary")}
                disabled={pushing}
                onClick={() => void push()}
              >
                <ArrowUp size={13} strokeWidth={2} />
                {pushing ? t("push.pushing") : t("push.push")}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
