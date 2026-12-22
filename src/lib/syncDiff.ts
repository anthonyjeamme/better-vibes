/**
 * Ce que le poste doit vraiment écrire dans la base : seulement ce qui manque
 * ou ce qui a changé.
 *
 * **Pourquoi.** Toutes les dix minutes, la synchronisation complète refaisait
 * un upsert de chaque projet et de chaque conversation du poste, archives
 * comprises. Un upsert réécrit la ligne même identique : une nouvelle version
 * dans la table, une entrée dans le journal de Postgres, et un message Realtime
 * portant la ligne entière — fil compris — vers chaque téléphone abonné. C'était
 * environ 80 % des écritures de la base (diagnostic du 22 décembre 2026).
 *
 * On lit donc d'abord ce que la base a (une lecture ne réveille personne), et
 * on n'écrit que la différence. Ce que la base aurait perdu est toujours
 * réécrit : une ligne absente est une ligne « à écrire ».
 *
 * Pur : `store/remote.ts` s'en sert, `scripts/try-syncdiff.ts` l'exerce.
 */

/** Une conversation telle que le poste veut la voir dans la base. */
export interface WantedConversation {
  local_id: string;
  title: string;
  kind: string;
  /** RFC 3339, ou vide : dans la liste. */
  archived_at: string;
}

/** Une conversation telle que la base l'a. */
export interface HadConversation {
  id: string;
  local_id: string;
  title: string | null;
  kind?: string | null;
  archived_at?: string | null;
}

/** Les colonnes que la base connaît : sans `extras.sql` ou `archive.sql`,
 *  elles manquent, et on ne les écrit pas. */
export interface Columns {
  kind: boolean;
  archived: boolean;
}

export interface Plan<Row> {
  /** Les lignes à écrire (upsert), complètes pour leurs colonnes. */
  write: Row[];
  /** Les lignes de la base que le poste n'a plus : leurs identifiants. */
  gone: string[];
  /** Les lignes déjà justes : identifiant local → identifiant dans la base. */
  kept: Map<string, string>;
}

/** Deux dates égales, quelle que soit leur écriture (`Z` ou `+00:00`,
 *  millisecondes ou pas). Vide et absent se valent. */
export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = a || "";
  const y = b || "";
  if (!x || !y) return !x && !y;
  const tx = Date.parse(x);
  const ty = Date.parse(y);
  if (Number.isNaN(tx) || Number.isNaN(ty)) return x === y;
  return tx === ty;
}

export function planConversations(
  projectId: string,
  wanted: readonly WantedConversation[],
  had: readonly HadConversation[],
  cols: Columns
): Plan<Record<string, unknown>> {
  const byLocal = new Map(had.map((h) => [h.local_id, h]));
  const want = new Set(wanted.map((w) => w.local_id));
  const write: Record<string, unknown>[] = [];
  const kept = new Map<string, string>();
  for (const w of wanted) {
    const h = byLocal.get(w.local_id);
    const same =
      !!h &&
      (h.title ?? "") === w.title &&
      (!cols.kind || (h.kind ?? "") === w.kind) &&
      (!cols.archived || sameInstant(h.archived_at, w.archived_at));
    if (same) {
      kept.set(w.local_id, h.id);
      continue;
    }
    const row: Record<string, unknown> = { project_id: projectId, local_id: w.local_id, title: w.title };
    if (cols.kind) row.kind = w.kind;
    if (cols.archived) row.archived_at = w.archived_at || null;
    write.push(row);
  }
  const gone = had.filter((h) => !want.has(h.local_id)).map((h) => h.id);
  return { write, gone, kept };
}

export interface WantedProject {
  local_id: string;
  name: string;
}

export interface HadProject {
  id: string;
  local_id: string;
  name: string | null;
}

export function planProjects(
  machineId: string,
  wanted: readonly WantedProject[],
  had: readonly HadProject[],
  now: string
): Plan<{ machine_id: string; local_id: string; name: string; updated_at: string }> {
  const byLocal = new Map(had.map((h) => [h.local_id, h]));
  const want = new Set(wanted.map((w) => w.local_id));
  const write: { machine_id: string; local_id: string; name: string; updated_at: string }[] = [];
  const kept = new Map<string, string>();
  for (const w of wanted) {
    const h = byLocal.get(w.local_id);
    if (h && (h.name ?? "") === w.name) {
      kept.set(w.local_id, h.id);
      continue;
    }
    write.push({ machine_id: machineId, local_id: w.local_id, name: w.name, updated_at: now });
  }
  const gone = had.filter((h) => !want.has(h.local_id)).map((h) => h.id);
  return { write, gone, kept };
}
