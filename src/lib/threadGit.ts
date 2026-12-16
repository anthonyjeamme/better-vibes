import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Repo } from "../components/CommitConfirm";
import { GIT_PUSHED, useAgentStream, written } from "../store/agentStream";

/**
 * **Où en est, dans git, ce qu'un fil a écrit.**
 *
 * La liste vient du fil (`written` : les fichiers que ses outils d'édition ont
 * écrits), l'état vient de git — modifié, commité sans être poussé, ou parti.
 * Rien n'est tenu à part : on relit les deux quand il le faut.
 *
 * Partagé par le bandeau des fichiers du fil (`ThreadFiles`), la carte de la
 * grille et l'avertissement à la fermeture : trois endroits, une seule façon
 * de compter — sinon la carte dirait « poussé » quand le fil dit « à commiter ».
 *
 * **Un commit est rattaché au fil par ses fichiers**, pas par qui l'a lancé :
 * le déroulé ne garde pas le hash qu'un `git commit` a imprimé. Deux fils qui
 * touchent le même fichier verront donc le même commit.
 */

export interface Commit {
  hash: string;
  subject: string;
}
interface Pending {
  head: string;
  commits: Commit[];
  /** Hash court → chemins, relatifs au dépôt. */
  touches: Record<string, string[]>;
}

export type GitState = "dirty" | "committed" | "pushed";

export interface Row {
  /** Relatif à la racine du projet, en `/` — ce qu'`openDoc` attend. */
  path: string;
  /** Le dépôt qui le porte (`""` pour la racine), et le chemin dans ce dépôt. */
  repo: string;
  rel: string;
  state: GitState;
  /** Les commits non poussés qui portent ce fichier. */
  commits: Commit[];
}

/**
 * Le chemin que l'agent nomme et celui que git nomme, rapprochés **par la
 * fin** : l'agent rend un chemin absolu dont la tête varie (`C:\…`, `/c/…`),
 * git un chemin relatif au dépôt.
 */
const samePath = (abs: string, rel: string) => {
  const a = abs.replace(/\\/g, "/").toLowerCase();
  const b = rel.replace(/\\/g, "/").toLowerCase();
  return a === b || a.endsWith(`/${b}`);
};

const join = (repo: string, p: string) => (repo ? `${repo}/${p}` : p);

/** Ce que git dit du projet : ses dépôts, et ce que chacun n'a pas poussé. */
interface Snapshot {
  repos: Repo[];
  pending: (Pending | null)[];
}

/**
 * **Une lecture de git par projet, pas une par carte.** Neuf cartes qui
 * finissent leur tour ensemble demanderaient neuf fois la même chose ; la
 * première lance la lecture, les autres prennent la même promesse. Elle reste
 * bonne une seconde et demie — assez pour une rafale, trop peu pour mentir.
 */
const snapshots = new Map<string, { at: number; p: Promise<Snapshot> }>();
const FRESH_MS = 1500;

function snapshotOf(projectId: string): Promise<Snapshot> {
  const hit = snapshots.get(projectId);
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.p;
  const p = (async () => {
    const repos = await invoke<Repo[]>("git_repos", { projectId }).catch(
      () => [] as Repo[]
    );
    const pending = await Promise.all(
      repos.map((r) =>
        r.ahead || r.unpublished
          ? invoke<Pending>("git_pending", { projectId, repo: r.path }).catch(
              () => null
            )
          : Promise.resolve(null)
      )
    );
    return { repos, pending };
  })();
  snapshots.set(projectId, { at: Date.now(), p });
  return p;
}

// Au retour dans la fenêtre, après un push : la lecture d'avant ne vaut plus.
// Enregistré une fois, au chargement du module — donc avant les cartes, qui
// relisent ensuite en se partageant une seule lecture neuve.
if (typeof window !== "undefined") {
  const forget = () => snapshots.clear();
  window.addEventListener("focus", forget);
  window.addEventListener(GIT_PUSHED, forget);
}

/** L'événement qui fait relire tout le monde : un commit, un push d'ici. */
export const GIT_CHANGED = "bv:git-changed";

/** Oublie la dernière lecture et prévient ceux qui affichent un état git. */
export function gitChanged(projectId: string) {
  snapshots.delete(projectId);
  window.dispatchEvent(new Event(GIT_CHANGED));
}

/** Chaque fichier écrit par le fil, avec son état dans git. */
export async function threadRows(
  projectId: string,
  wrote: readonly string[],
  fresh = false
): Promise<Row[]> {
  if (wrote.length === 0) return [];
  if (fresh) snapshots.delete(projectId);
  const { repos, pending } = await snapshotOf(projectId);

  return wrote.map((abs): Row => {
    for (const r of repos) {
      const hit = r.changes.find((c) => samePath(abs, join(r.path, c.path)));
      if (hit) {
        return {
          path: join(r.path, hit.path),
          repo: r.path,
          rel: hit.path,
          state: "dirty",
          commits: [],
        };
      }
    }
    for (let i = 0; i < repos.length; i++) {
      const p = pending[i];
      if (!p) continue;
      const r = repos[i];
      let rel = "";
      const commits = p.commits.filter((c) =>
        Object.entries(p.touches).some(
          ([h, paths]) =>
            (c.hash.startsWith(h) || h.startsWith(c.hash)) &&
            paths.some((x) => {
              const ok = samePath(abs, join(r.path, x));
              if (ok) rel = x;
              return ok;
            })
        )
      );
      if (commits.length) {
        return { path: join(r.path, rel), repo: r.path, rel, state: "committed", commits };
      }
    }
    return { path: abs, repo: "", rel: abs, state: "pushed", commits: [] };
  });
}

/** Le résumé qu'on lit d'un coup d'œil : combien à commiter, combien à pousser. */
export interface GitSummary {
  touched: number;
  dirty: Row[];
  /** Les commits non poussés qui portent au moins un fichier du fil. */
  commits: number;
  /** Les dépôts où le fil a quelque chose à commiter ou à pousser. */
  repos: string[];
}

export function summarize(rows: readonly Row[]): GitSummary {
  const dirty = rows.filter((r) => r.state === "dirty");
  const committed = rows.filter((r) => r.state === "committed");
  const hashes = new Set(committed.flatMap((r) => r.commits.map((c) => c.hash)));
  const repos = [...new Set([...dirty, ...committed].map((r) => r.repo))];
  return { touched: rows.length, dirty, commits: hashes.size, repos };
}

/** Rien à commiter ni à pousser. */
export const settled = (s: GitSummary) => s.dirty.length === 0 && s.commits === 0;

/**
 * Les lignes d'un fil, tenues à jour : à chaque fin de tour (c'est là que les
 * fichiers bougent), au retour dans la fenêtre (un commit fait à la main dans
 * un terminal ne finit aucun tour ici), et après un commit ou un push.
 */
export function useThreadRows(projectId: string, thread: string, enabled = true) {
  const { turnSeq } = useAgentStream(thread);
  const [rows, setRows] = useState<Row[]>([]);
  // `written` lit le déroulé du fil ; le tour qui finit est le moment où il a
  // changé, d'où la dépendance à `turnSeq` plutôt qu'aux entrées.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wrote = useMemo(() => (enabled ? written(thread) : []), [thread, turnSeq, enabled]);

  const read = useCallback(() => {
    let live = true;
    void threadRows(projectId, wrote).then((r) => live && setRows(r));
    return () => {
      live = false;
    };
  }, [projectId, wrote]);

  useEffect(() => read(), [read]);

  useEffect(() => {
    const again = () => void read();
    window.addEventListener("focus", again);
    window.addEventListener(GIT_PUSHED, again);
    window.addEventListener(GIT_CHANGED, again);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener(GIT_PUSHED, again);
      window.removeEventListener(GIT_CHANGED, again);
    };
  }, [read]);

  return { wrote, rows };
}
