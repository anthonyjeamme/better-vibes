/**
 * What a note can point at.
 *
 * **A reference is a link to a real file, and nothing else.** A task is
 * `.better-vibes/tasks/<id>.md`, a conversation is
 * `.better-vibes/logs/transcript-<id>.json` — both already exist, both are in
 * the repo, both are readable by an agent without going through us. So we
 * invent no identifier scheme, no `task:` protocol, no side table: the note
 * says where the thing lives, in the one notation markdown already has.
 *
 * That the paths are relative is the same reason as for attachments: this file
 * is cloned, moved, read on another machine. `notes.rs` handles that boundary
 * for `attachments/`; here we write relative from the start, since a task's
 * folder is as fixed as an attachment's.
 *
 * The label carries the title, and it is the whole point. `20260803120001.md`
 * is exactly the unreadable identifier we took out of the transcript months
 * ago; it has no business coming back into a note.
 */
import { invoke } from "@tauri-apps/api/core";
import type { Task } from "../tasks";

/** L'antislash, nommé : l'écrire en littéral dans une expression régulière
 * est la source d'erreur la plus banale de ce fichier. */
const SEP = String.fromCharCode(92);

/** One thing you can name, as the menu shows it. */
export interface Refable {
  /** Repo-relative, and it is the file that really holds it. */
  path: string;
  label: string;
  /** Which list it came from — the menu groups by it. */
  kind: "task" | "conversation" | "document";
  /** A word about its state, when it has one. Never a category of ours. */
  hint?: string;
}

interface Conversation {
  id: string;
  title: string;
  kind: string;
}

interface Listed {
  path: string;
  name: string;
}

/** Le nom sans son extension : `.md` est vrai de tous, donc n'apprend rien. */
const bare = (name: string) => name.replace(/[.](md|markdown|mdx)$/i, "");

/**
 * Read at the moment the menu opens, never held.
 *
 * A task changes state, a conversation is renamed, and a list kept in memory
 * would offer yesterday's titles. It is two file reads on a keystroke — the
 * disk is in the way of nothing.
 */
export async function refables(projectId: string): Promise<Refable[]> {
  const [tasks, conversations, documents] = await Promise.all([
    invoke<Task[]>("tasks_list", { projectId }).catch(() => [] as Task[]),
    invoke<Conversation[]>("conversations_list", { projectId }).catch(
      () => [] as Conversation[]
    ),
    invoke<Listed[]>("document_list", { projectId }).catch(() => [] as Listed[]),
  ]);

  return [
    ...tasks.map((t) => ({
      path: `.better-vibes/tasks/${t.id}.md`,
      label: t.title || t.id,
      kind: "task" as const,
      hint: t.state,
    })),
    // Un document est déjà un chemin du dépôt : il n'y a rien à traduire, et
    // c'est exactement pourquoi l'agent saura le lire sans qu'on lui explique.
    // Avant les conversations, parce qu'on désigne bien plus souvent une spec
    // qu'un fil d'il y a trois semaines.
    ...documents.map((d) => ({
      path: d.path,
      label: bare(d.name),
      kind: "document" as const,
    })),
    // A notes tab isn't a conversation: nobody answers in it, and pointing a
    // note at a note would be pointing at itself.
    ...conversations
      // Un enchaînement non plus : il n'a pas de transcrit à lui.
      .filter((c) => c.kind !== "notes" && c.kind !== "chain" && c.kind !== "process")
      .map((c) => ({
        path: `.better-vibes/logs/transcript-${c.id}.json`,
        label: c.title || c.id,
        kind: "conversation" as const,
      })),
  ];
}

/**
 * What survives typing.
 *
 * Loose on purpose: you remember two words out of a title, not its beginning.
 * A prefix match would find nothing on “navigateur” when the task is called
 * “Rendre le navigateur utilisable”, and finding nothing is what makes people
 * stop using a menu.
 */
export function matching(all: Refable[], query: string): Refable[] {
  const q = query.trim().toLowerCase();
  if (!q) return all;
  const words = q.split(/\s+/);
  return all.filter((r) => {
    const hay = r.label.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * L'inverse : ce qu'un chemin désigne.
 *
 * Le pendant de `refables`, et volontairement juste en dessous. C'est le même
 * fait dit dans les deux sens — où vit une tâche, et à quoi reconnaît-on qu'un
 * chemin en est une — et les séparer, c'est se garantir qu'un jour l'un des
 * deux changera sans l'autre.
 *
 * `null` pour tout le reste : une pièce jointe, un fichier quelconque. On ne
 * devine pas, et une puce sans rien derrière reste une puce.
 */
export function whatIs(path: string): { kind: Refable["kind"]; id: string } | null {
  // Écrit relatif, mais on peut relire une note où un chemin absolu a survécu :
  // seule la fin nous intéresse.
  const clean = path.split(SEP).join("/");
  const task = clean.match(/[.]better-vibes[/]tasks[/](\d+)[.]md$/);
  if (task) return { kind: "task", id: task[1] };
  const convo = clean.match(/[.]better-vibes[/]logs[/]transcript-([\w-]+)[.]json$/);
  if (convo) return { kind: "conversation", id: convo[1] };
  // Un markdown du dépôt s'ouvre — c'est un document, et son identité est son
  // chemin ; il n'y a pas d'identifiant à en extraire. Ce qui vit sous
  // `.better-vibes/` est exclu : les deux lignes du dessus l'ont déjà lu, et le
  // reste y est du travail, pas de la documentation.
  if (!clean.includes(".better-vibes/") && /[.](md|markdown|mdx)$/i.test(clean)) {
    return { kind: "document", id: clean };
  }
  return null;
}
