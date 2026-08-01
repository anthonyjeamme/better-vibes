import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp, ChevronRight, RotateCw, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import Modal from "./Modal";
import type { Repo } from "./CommitConfirm";
import styles from "./PushConfirm.module.scss";

const cn = getClassName(styles);

interface Commit {
  hash: string;
  date: string;
  author: string;
  subject: string;
}
interface FileChange {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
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
  files: FileChange[];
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

/** Ce qui est désigné, d'un côté ou de l'autre. Jamais les deux à la fois. */
type Picked = { kind: "commit" | "file"; id: string } | null;

const n = (v: number) => v.toLocaleString("fr-FR");

/** Le dossier se tronque, le nom du fichier reste toujours lisible en entier. */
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
 * Ce qui décolle, avant que ça décolle.
 *
 * Un push est une publication : il déclenche des CI, notifie des gens, déploie.
 * On ne le fait pas sans avoir vu ce qu'il contient.
 *
 * Deux chargements distincts : **les faits sont gratuits et instantanés,
 * l'analyse est générée et arrive après.** L'écran est complet et décidable sans
 * elle. Aucun nombre affiché ici ne vient d'un modèle.
 *
 * Les deux colonnes ne sont pas deux listes côte à côte : elles portent **la
 * même relation, lue dans les deux sens**. On désigne un commit, ses fichiers
 * ressortent ; on désigne un fichier, ses commits et ses chantiers ressortent.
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
  const [pending, setPending] = useState<Pending | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  const [slow, setSlow] = useState(false);
  const [waited, setWaited] = useState(false);
  const [picked, setPicked] = useState<Picked>(null);
  // Un ensemble, pas un accordéon : plusieurs chantiers peuvent rester ouverts.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    invoke<Pending>("git_pending", { projectId, repo: repo.path })
      .then(setPending)
      .catch((e) => setError(String(e)));
  }, [projectId, repo.path]);

  // Une analyse à la fois. En dev, React monte les composants deux fois : sans
  // ce garde, chaque ouverture lançait **deux** analyses concurrentes, qui
  // manquaient toutes les deux le cache puisque aucune n'avait encore écrit.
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

  // Sans analyse — pas encore là, ou en panne — les commits restent groupés en
  // un seul bloc. On ne perd jamais la liste.
  const groups = useMemo<Chantier[]>(() => {
    if (analysis?.chantiers.length) return analysis.chantiers;
    if (!pending?.commits.length) return [];
    return [
      {
        label: "Contents",
        detail: "",
        hashes: pending.commits.map((c) => c.hash),
      },
    ];
  }, [analysis, pending]);

  // Un groupe unique n'a rien à cacher : il s'ouvre.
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

  // Commit désigné → ses fichiers.
  const touchedFiles = useMemo(
    () =>
      picked?.kind === "commit"
        ? new Set(pending?.touches[picked.id] ?? [])
        : null,
    [picked, pending]
  );

  // Fichier désigné → ses commits. La même table, lue à l'envers.
  const concernedCommits = useMemo(() => {
    if (picked?.kind !== "file" || !pending) return null;
    const out = new Set<string>();
    for (const [hash, paths] of Object.entries(pending.touches)) {
      if (paths.includes(picked.id)) out.add(hash);
    }
    return out;
  }, [picked, pending]);

  // Désigner un fichier ouvre les chantiers qui le concernent : surligner ce
  // qu'on ne peut pas voir ne servirait à rien.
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
      onPushed();
    } catch (e) {
      setError(String(e));
      setPushing(false);
    }
  };

  // `git_pending` ne fait que du git : il revient en quelques dizaines de
  // millisecondes. Annoncer « lecture en cours » pour ça, c'est un
  // clignotement, pas une information — et la modale sauterait de taille juste
  // après. On attend donc d'avoir les faits pour l'ouvrir, avec un filet à
  // 400 ms si le dépôt est vraiment lent.
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 400);
    return () => clearTimeout(t);
  }, []);

  // Même raisonnement pour le regroupement : quand il sort du cache, la réponse
  // arrive en quelques millisecondes. Annoncer « regroupement en cours » avant
  // de savoir donnerait un clignotement à chaque ouverture — et donnerait
  // l'impression que le cache n'a pas marché.
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 300);
    return () => clearTimeout(t);
  }, []);

  if (!pending && !error && !slow) return null;

  const t = pending?.tally;
  // Deux colonnes seulement quand il y a de quoi les remplir : « rien à
  // pousser » n'a pas besoin de neuf cents pixels.
  const big = !!pending && pending.commits.length > 0;

  return (
    <Modal
      title={`Push ${repo.name}`}
      subtitle={`vers la branche distante de ${repo.branch}`}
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

        {!pending && <p {...cn("meta")}>Reading what will go out…</p>}

        {pending && pending.commits.length === 0 && (
          <p {...cn("meta")}>Nothing to push: the branch is up to date.</p>
        )}

        {pending && t && pending.commits.length > 0 && (
          <>
            {/* L'ampleur d'abord : c'est la seule chose qu'on lit toujours. */}
            <div {...cn("tally")}>
              <span {...cn("tag")}>
                {n(t.commits)} commit{t.commits > 1 ? "s" : ""}
              </span>
              <span {...cn("tag")}>
                {n(t.files)} fichier{t.files > 1 ? "s" : ""}
              </span>
              <span {...cn("tag", "plus")}>+{n(t.insertions)}</span>
              <span {...cn("tag", "minus")}>−{n(t.deletions)}</span>
            </div>

            {/* Deux zones qui défilent chacune chez elle : déplier un
                chantier ne déplace jamais ce qu'on lisait à côté. */}
            <div {...cn("columns")}>
              <div {...cn("left")}>
                {!analysis && waited && (
                  <p {...cn("pendingLine")}>Grouping…</p>
                )}

                {analysis?.error && (
                  <p {...cn("failed")}>
                    <TriangleAlert size={12} strokeWidth={1.75} />
                    Analyse indisponible — {analysis.error}
                    <button {...cn("retry")} onClick={analyze}>
                      <RotateCw size={11} strokeWidth={2} />
                      retry
                    </button>
                  </p>
                )}

                {analysis?.headline && (
                  <p {...cn("headline")}>{analysis.headline}</p>
                )}

                <h3 {...cn("colhead")}>
                  Commits
                  {concernedCommits && (
                    <span {...cn("scope")}>
                      {n(concernedCommits.size)} sur {n(pending.commits.length)}
                    </span>
                  )}
                </h3>

                {/* Le groupement est l'index des commits, pas un texte à côté :
                    on déplie un chantier pour voir ce qu'il contient. */}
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
                    Fichiers
                    {touchedFiles && (
                      <span {...cn("scope")}>
                        {n(touchedFiles.size)} sur {n(pending.files.length)}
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
                          title={`${f.commits} commit${
                            f.commits > 1 ? "s" : ""
                          } · ${f.path}`}
                        >
                          <Path path={f.path} />
                          {f.binary ? (
                            <span {...cn("bin")}>binaire</span>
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
                          {/* Un fichier touché une seule fois est le cas
                              ordinaire et ne dit rien : on n'affiche que la
                              reprise. La colonne ne s'allume donc que là où le
                              travail est revenu. */}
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

            {/* Sortie à gauche, action à droite : l'irréversible est au bout
                du geste, pas sur le chemin. */}
            <div {...cn("actions")}>
              <button {...cn(":btn", ":ghost")} onClick={onClose}>
                Cancel
              </button>
              <button
                {...cn(":btn", ":primary")}
                disabled={pushing}
                onClick={() => void push()}
              >
                <ArrowUp size={13} strokeWidth={2} />
                {pushing ? "Envoi…" : "Push"}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
