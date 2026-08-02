import { invoke } from "@tauri-apps/api/core";
import { stamp, stampId } from "./lib/stamp";

export type TaskState =
  | "en_attente"
  | "en_cours"
  | "a_valider"
  | "terminee"
  | "echouee"
  /** L'agent s'est arrêté seul : trop gros, ou plus compliqué que prévu.
   *  Ce n'est pas un échec, c'est une question qui attend une conversation. */
  | "bloquee";

export interface Check {
  text: string;
  done: boolean;
}

export interface Task {
  id: string;
  title: string;
  state: TaskState;
  created: string;
  updated: string;
  request: string;
  result: string;
  /**
   * Ce que l'agent a vu **sans le faire** : un problème à côté, une piste.
   *
   * Le temps qui manquait au compte rendu. « Fait » et « à vérifier » avaient
   * leur place ; ce qui se remarque en chemin n'en avait aucune, donc se
   * perdait. Vide est normal.
   */
  notes: string;
  checks: Check[];
  /** Le commit qui a clos la tâche — vide tant qu'elle ne l'est pas. */
  commit: string;
  /** Tâche parente. Vide au premier rang : une sous-tâche n'est pas une carte. */
  parent: string;
  /** La capture que cette sous-tâche résout, s'il y en a une. */
  capture: string;
  /** Chemin relatif de la photo de l'endroit, recopié depuis la capture. */
  shot: string;
  /**
   * Les zones du produit que la tâche touche. Vide est l'état normal.
   *
   * Plusieurs, volontairement : une retouche en touche souvent deux, et ce
   * n'est pas une raison de la scinder. Voir `docs/ordonnanceur.md`.
   */
  domain: string[];
  /**
   * Ce que la tâche est : `bug`, `feature`, `chore`. Vide = pas classé.
   *
   * Un axe distinct du domaine, et qui ne doit jamais servir d'empreinte : la
   * charte (§3) écarte « bugs / features / dette » comme découpage parce que ça
   * ne correspond à aucune zone de fichiers. Le domaine dit *où*, la nature dit
   * *quoi*.
   */
  nature: string;
}

const newId = () => stampId();

export const tasks = {
  list: (projectId: string) => invoke<Task[]>("tasks_list", { projectId }),

  create: (
    projectId: string,
    title: string,
    request?: string,
    /** Rattachement : une sous-tâche, la capture qu'elle résout, sa photo. */
    link?: { parent?: string; capture?: string; shot?: string }
  ) =>
    invoke<Task>("task_create", {
      projectId,
      title,
      request: request ?? null,
      parent: link?.parent ?? null,
      capture: link?.capture ?? null,
      shot: link?.shot ?? null,
      stamp: stamp(),
      id: newId(),
    }),

  setState: (projectId: string, id: string, state: TaskState) =>
    invoke<Task>("task_set_state", { projectId, id, state, stamp: stamp() }),

  setResult: (
    projectId: string,
    id: string,
    result: string,
    checks: string[],
    notes = ""
  ) =>
    invoke<Task>("task_set_result", {
      projectId,
      id,
      result,
      notes,
      checks,
      stamp: stamp(),
    }),

  setCommit: (projectId: string, id: string, commit: string) =>
    invoke<Task>("task_set_commit", { projectId, id, commit, stamp: stamp() }),

  /** Corrige la nature. Une valeur hors vocabulaire déclasse. */
  setNature: (projectId: string, id: string, nature: string) =>
    invoke<Task>("task_set_nature", { projectId, id, nature }),

  /** Retire la tâche et ses sous-tâches. Refusé si elle est en cours. */
  remove: (projectId: string, id: string) =>
    invoke<void>("task_delete", { projectId, id }),

  toggleCheck: (projectId: string, id: string, index: number, done: boolean) =>
    invoke<Task>("task_toggle_check", {
      projectId,
      id,
      index,
      done,
      stamp: stamp(),
    }),
};

/**
 * La consigne envoyée à l'agent.
 *
 * Le rendu est imposé : un résumé et une liste de vérifications, en JSON. C'est
 * l'invariant 7 — « y a-t-il quelque chose à tester ? » doit se répondre par un
 * champ, jamais par la lecture attentive d'un pavé.
 */
export function taskPrompt(request: string, style = ""): string {
  // **La forme est imposée, le registre se règle.** L'une est un contrat — le
  // fichier a des sections, l'écran a un composant par champ, et une structure
  // qu'on peut configurer est une structure sur laquelle rien ne peut se
  // construire. L'autre est une affaire de projet, et elle n'a aucune raison
  // d'être la même partout.
  const register = style.trim()
    ? `\n\nRegistre attendu dans ce projet, applique-le aux trois champs : ${style.trim()}`
    : "";

  return `${request}

---
Quand tu as terminé, termine ta réponse par un bloc \`\`\`json contenant exactement :

{"resume": "…", "notes": "…", "checks": ["…", "…"]}

- \`resume\` : **ce qui a été fait**. Factuel, quelques lignes, en citant les fichiers touchés. Pas le récit de ta démarche.
- \`notes\` : **ce que tu as vu sans le faire** — un problème à côté, une piste, une dette aperçue en passant. Chaîne vide s'il n'y a rien : la plupart des tâches ne signalent rien, et une remarque inventée coûte plus qu'elle ne rapporte.
- \`checks\` : **ce qu'il reste à vérifier** par l'humain. Une action par ligne, avec le résultat attendu. Liste vide si rien ne se vérifie à la main.${register}`;
}

/** Extrait le bloc JSON final du texte d'un tour. */
export function parseTaskResult(
  text: string
): { resume: string; notes: string; checks: string[] } | null {
  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return {
      resume: String(parsed.resume ?? ""),
      notes: String(parsed.notes ?? ""),
      checks: Array.isArray(parsed.checks) ? parsed.checks.map(String) : [],
    };
  } catch {
    return null;
  }
}
