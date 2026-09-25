import { invoke } from "@tauri-apps/api/core";
import { stamp, stampId } from "./lib/stamp";

export type TaskState =
  | "en_attente"
  /** L'agent a lu, il n'a rien écrit, et il rend ce qu'il a compris. */
  | "cadrage"
  | "en_cours"
  | "a_valider"
  | "terminee"
  | "echouee"
  /** The agent stopped on its own: too big, or more complicated than expected.
   *  That isn't a failure, it's a question waiting for a conversation. */
  | "bloquee"
  /** Retirée avant d'avoir rien touché. */
  | "annulee"
  /** Coupée en plein travail par l'humain : des fichiers ont pu rester à moitié. */
  | "interrompue";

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
   * What the agent saw **without doing it**: a problem next door, a lead.
   *
   * The movement the report was missing. “Done” and “to check” had their place;
   * what gets noticed along the way had none, so it was lost. Empty is normal.
   */
  notes: string;
  /** Ce que l'agent a compris de la demande, reformulé. Vide avant cadrage. */
  grasp: string;
  /** Les fichiers qu'il compte toucher. Une prédiction, pas une promesse. */
  touch: string[];
  /** Comment il prouvera que c'est juste. */
  proof: string;
  /** Ce dont il n'est pas sûr. Non vide, la tâche part en `bloquee`. */
  unsure: string;
  /**
   * Ce qu'on vise, et **à quoi on saura que c'est fini**.
   *
   * Ce qui distingue un **but** d'une tâche : une tâche porte sa méthode de
   * preuve, un but porte sa définition de fin. Vide pour l'écrasante majorité
   * des tâches — une retouche n'a pas de but, elle a une demande.
   */
  goal: string;
  /**
   * Les arbitrages pris en discutant, avec leur raison.
   *
   * **N'importe quelle tâche peut en porter**, pas seulement un but : une
   * retouche tranche parfois pour de bon. Vide reste le cas courant, et c'est
   * ce qui fait la valeur du champ — on y cherche les arbitrages qui comptent.
   */
  decisions: string;
  /**
   * **Ce qui reste et n'a pas encore de tâche.**
   *
   * Ce qui empêche `3/7` de mentir : une progression dérivée ne dit la vérité
   * que si la liste est complète. Une liste de choses, jamais un plan.
   */
  frontier: string[];
  checks: Check[];
  /** The commit that closed the task — empty while it isn't closed. */
  commit: string;
  /** Parent task. Empty at the top level: a subtask isn't a card. */
  parent: string;
  /**
   * **La tâche dont celle-ci est née.** Un lien latéral, sans hiérarchie.
   *
   * `parent` découpe ce qui était prévu ; celui-ci relie ce qui ne l'était pas
   * — on travaillait sur une chose, elle en a fait apparaître une autre. Une
   * seule origine : un ensemble deviendrait un « voir aussi ».
   */
  born: string;
  /**
   * **Le sujet dont cette tâche relève.** Vide hors de tout cap.
   *
   * Posé par l'atelier au moment de la création, depuis le fil où elle est née
   * — jamais saisi. C'est ce lien qui donne un acquis à un sujet : sans lui, un
   * cap ne dit que l'intention, et reprendre un fil oblige à tout reconstruire.
   */
  subject: string;
  /** The capture this subtask resolves, if there is one. */
  capture: string;
  /** Relative path to the shot of the spot, copied from the capture. */
  shot: string;
  /**
   * The areas of the product the task touches. Empty is the normal state.
   *
   * Several, deliberately: one touch-up often affects two, and that is no
   * reason to split it. See `docs/ordonnanceur.md`.
   */
  domain: string[];
  /**
   * What the task is: `bug`, `feature`, `chore`. Empty = unclassified.
   *
   * An axis distinct from the domain, and one that must never serve as a
   * footprint: the charter (§3) rules out “bugs / features / debt” as a split
   * because it maps to no area of files. The domain says *where*, the nature
   * says *what*.
   */
  nature: string;
  /** L'onglet d'enchaînement qui l'a envoyée. Vide pour toutes les autres. */
  chain: string;
  /** Cadrer d'abord, et attendre qu'on valide, plutôt que partir droit. */
  confirm: boolean;
  /** Son dernier passage en `en_cours`. Vide si elle n'est jamais partie. */
  started: string;
}

/**
 * **Le fil d'une tâche, et pourquoi ce n'est plus `main`.**
 *
 * Toutes les exécutions parlaient au même fil : celui de l'atelier, qui n'est
 * pas un enregistrement de `conversations.json` — donc absent de « Les Fils »,
 * et jamais balayé par le compactage automatique, qui ne connaît que cette
 * liste. Tant qu'on lançait à la main, trois tâches dans la soirée, ça tenait.
 * Enchaînées, la douzième y relisait les onze précédentes à chaque appel, et le
 * coût montait comme le carré sans que rien ne l'affiche.
 *
 * Une clé par tâche, et la session s'arrête avec la tâche. Chacune paie son
 * propre contexte et rien d'autre. C'est ce qui rend la file tenable, et c'est
 * pour ça qu'elle vient avant elle.
 *
 * **Pas un enregistrement de conversation pour autant.** Un fil de tâche naît
 * et meurt dans le même quart d'heure : il ne refroidit jamais, il n'a rien à
 * faire compacter, et l'inscrire dans « Les Fils » y ferait défiler des lignes
 * mortes. Ce qui reste d'une tâche, c'est son compte rendu — le transcript est
 * sur le disque pour qui veut creuser.
 */
export const taskThread = (id: string) => `task:${id}`;

/**
 * Ce que dit le bouton de la file, aux deux endroits où il existe.
 *
 * Trois cas et non deux, depuis que le bouton reste visible sans rien en
 * attente : « Enchaîner les 0 en attente » serait une phrase qu'aucune langue
 * ne dit. Le compte nul a sa propre formulation, qui parle de ce qui viendra
 * plutôt que de ce qui manque.
 *
 * Ici et pas dans un composant : le tableau et le panneau des conversations
 * doivent lire la même chose, et deux copies de ce choix finiraient par
 * diverger.
 */
export const queueKey = (on: boolean, waiting: number) =>
  on ? "tasks.queueOff" : waiting > 0 ? "tasks.queueOn" : "tasks.queueNone";

const newId = () => stampId();

export const tasks = {
  list: (projectId: string) => invoke<Task[]>("tasks_list", { projectId }),

  create: (
    projectId: string,
    title: string,
    request?: string,
    /** Attachment: a subtask, the capture it resolves, its shot — or the
     *  chain tab that sent it, and how. */
    link?: {
      parent?: string;
      capture?: string;
      shot?: string;
      chain?: string;
      confirm?: boolean;
    }
  ) =>
    invoke<Task>("task_create", {
      projectId,
      title,
      request: request ?? null,
      parent: link?.parent ?? null,
      capture: link?.capture ?? null,
      shot: link?.shot ?? null,
      chain: link?.chain ?? null,
      confirm: link?.confirm ?? null,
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

  /**
   * Le cadrage rendu par l'agent, avant qu'il n'écrive quoi que ce soit.
   *
   * Le Rust décide de l'état : `cadrage` si rien ne coince, `bloquee` s'il a un
   * doute — une tâche ambiguë remonte en question au lieu de partir en travaux.
   */
  setFraming: (
    projectId: string,
    id: string,
    f: { grasp: string; touch: string[]; proof: string; unsure: string }
  ) =>
    invoke<Task>("task_set_framing", {
      projectId,
      id,
      ...f,
      stamp: stamp(),
    }),

  /**
   * La frontière, réécrite en entier — ajout comme retrait.
   *
   * En entier parce que le geste qui compte est le **retrait** : un élément
   * quitte la liste en devenant une sous-tâche. Une liste qui ne fait que
   * grandir cesse d'être un compte honnête, et `3/7 · 2 sans tâche` se remet à
   * mentir dans l'autre sens.
   */
  setFrontier: (projectId: string, id: string, frontier: string[]) =>
    invoke<Task>("task_set_frontier", {
      projectId,
      id,
      frontier,
      stamp: stamp(),
    }),

  /** Corrects the nature. A value outside the vocabulary unclassifies. */
  setNature: (projectId: string, id: string, nature: string) =>
    invoke<Task>("task_set_nature", { projectId, id, nature }),

  /** Removes the task and its subtasks. Refused if it is running. */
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
 * The instruction sent to the agent.
 *
 * The output shape is imposed: a summary and a list of checks, in JSON. That's
 * invariant 7 — “is there anything to test?” must be answered by a field, never
 * by carefully reading a slab.
 */
export function taskPrompt(request: string, style = ""): string {
  // **The shape is imposed, the register is configurable.** One is a contract —
  // the file has sections, the screen has one component per field, and a
  // structure you can configure is a structure nothing can be built on. The
  // other is a project matter, and has no reason to be the same everywhere.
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

/**
 * **Une retouche : on reprend une tâche rendue, sur le même fil.**
 *
 * L'agent retrouve sa mémoire par `session/load` — il sait ce qu'il a fait,
 * il n'y a rien à lui rappeler. Ce qui change, c'est le compte rendu : il
 * **remplace** le précédent, donc il doit dire l'état de toute la tâche et pas
 * seulement de la retouche. Sinon une vérification encore à faire disparaît de
 * l'écran parce que le dernier message parlait d'autre chose.
 */
export function followPrompt(text: string, style = ""): string {
  return taskPrompt(
    `${text}

(Retouche de la tâche que tu viens de rendre. Ton compte rendu remplace le précédent : il décrit la tâche entière après cette retouche, et reprend les vérifications d'avant qui tiennent toujours.)`,
    style
  );
}

export { parseReport as parseTaskResult } from "./lib/report";
