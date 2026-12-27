/**
 * **Un chantier : un travail suivi, et ce qu'on dit à son chef.**
 *
 * Pur : du texte et un état entrent, un état ou un texte sort. Le disque et les
 * agents sont dans `store/chantier.ts`. Banc : `scripts/try-chantier.ts`.
 *
 * Le chef n'a pas de mémoire de conversation. Chaque message de l'humain ouvre
 * une session neuve, qui reçoit la fiche, l'état des sous-tâches et les deux
 * derniers échanges : jamais froid, jamais plus long.
 */

export interface Sheet {
  goal: string;
  state: string;
  decisions: string[];
}

export interface Sub {
  kind: "conversation" | "process";
  /** La conversation, ou la tâche de process. */
  id: string;
  title: string;
  created: string;
}

/** Un message de l'humain, et la réponse du chef. Sans `reply` : il travaille. */
export interface Turn {
  /** La session qui y répond (`chiefId`). */
  id: string;
  at: string;
  text: string;
  reply?: string;
  failed?: boolean;
}

export interface Chantier {
  format: 1;
  id: string;
  title: string;
  created: string;
  updated: string;
  sheet: Sheet;
  subs: Sub[];
  turns: Turn[];
}

/**
 * `ready` : l'agent a rendu son tour, à lire. `done` : close — conversation
 * archivée ou fermée, process fini. Finir un tour n'est pas finir le sujet.
 */
export type SubState = "needs" | "failed" | "working" | "ready" | "done";
export type Status = SubState | "empty";

export interface Seen {
  state: SubState;
  /** Ses derniers mots, ou ce qu'elle fait. */
  line: string;
}

/** Du plus pressant au plus calme : le chantier prend le premier présent. */
const RANK: SubState[] = ["needs", "failed", "working", "ready", "done"];

/** L'état d'un chantier se déduit, il ne s'écrit pas. */
export const statusOf = (states: SubState[]): Status => RANK.find((s) => states.includes(s)) ?? "empty";

/** Le tour du chef qui n'a pas encore sa réponse. */
export const running = (c: Chantier): Turn | undefined => c.turns.find((t) => t.reply === undefined);

/** `h`, que nulle autre conversation ne porte. Jumeau de `is_chief` (`process.rs`). */
export const chiefId = (now: number, salt: string) => `h${now.toString(36)}${salt}`;
export const isChief = (id: string) => /^h[0-9a-z]{9,12}$/.test(id);

// ------------------------------------------------------------------- la fiche

export const LIMITS = { goal: 600, state: 1500, decision: 300, decisions: 8 };

/**
 * Réécrit la fiche. Ce qui n'est pas donné reste ; ce qui est donné
 * **remplace**. Trop long est refusé et non coupé : c'est à l'agent de choisir
 * ce qui saute.
 */
export function rewrite(sheet: Sheet, patch: { goal?: unknown; state?: unknown; decisions?: unknown }): Sheet {
  const text = (name: "goal" | "state", v: unknown): string => {
    if (v === undefined || v === null) return sheet[name];
    const s = String(v).trim();
    if (s.length > LIMITS[name]) {
      throw new Error(`\`${name}\` fait ${s.length} caractères, ${LIMITS[name]} au plus : réécris plus court. Rien n'a changé.`);
    }
    return s;
  };
  const goal = text("goal", patch.goal);
  if (!goal) throw new Error("Le but ne peut pas être vide. Rien n'a changé.");
  let { decisions } = sheet;
  if (patch.decisions !== undefined && patch.decisions !== null) {
    if (!Array.isArray(patch.decisions)) throw new Error("`decisions` est une liste de phrases. Rien n'a changé.");
    decisions = patch.decisions.map((d) => String(d).trim()).filter(Boolean);
    if (decisions.length > LIMITS.decisions) {
      throw new Error(`${decisions.length} décisions, ${LIMITS.decisions} au plus : fusionne ou retire les moins utiles. Rien n'a changé.`);
    }
    const long = decisions.find((d) => d.length > LIMITS.decision);
    if (long) throw new Error(`Décision trop longue (${LIMITS.decision} caractères au plus) : « ${long.slice(0, 60)}… ». Rien n'a changé.`);
  }
  return { goal, state: text("state", patch.state), decisions };
}

// ------------------------------------------------------------ ce qui part au chef

export const clip = (s: string, max: number) => {
  const one = s.trim();
  return one.length > max ? `${one.slice(0, max).trimEnd()}…` : one;
};
const line = (s: string, max: number) => clip(s.replace(/\s+/g, " "), max);

const WORD: Record<SubState, string> = {
  needs: "attend une réponse de l'humain",
  failed: "en échec",
  working: "au travail",
  ready: "a rendu son tour, à lire",
  done: "terminée",
};

const RULES = `Tu es le chef de chantier. Un chantier est un travail suivi dans Better Vibes : une fiche courte et des sous-tâches menées par d'autres agents. L'humain te parle pour savoir où on en est, trancher, et faire avancer.

- Tu repars de zéro à chaque message : tout ce que tu sais est ci-dessous. Ce qui doit survivre à ce tour va dans la fiche.
- Tu ne fais pas le travail toi-même : tu ne modifies aucun fichier. Lire pour comprendre est permis. Pour faire avancer, ouvre une conversation (chantier_open) ou lance un process du projet s'il y en a un qui convient (process_list, process_start).
- L'agent d'une sous-tâche ne lit ni la fiche en entier ni cet échange : sa consigne doit se suffire.
- Ne lance une sous-tâche que si l'humain la demande ou si son message l'implique clairement ; sinon propose.
- Une sous-tâche avance seule. Ne l'attends pas : dis ce que tu as lancé et termine.
- Avant de dire ce qu'une sous-tâche a trouvé, lis-la (chantier_read).
- Quand l'état a changé ou que quelque chose est tranché, réécris la fiche (chantier_update) avant de répondre. Elle se remplace, elle ne s'allonge pas. Ne change le but que si l'humain le change.
- Réponds court, dans la langue de l'humain, sans réciter la fiche : il l'a sous les yeux.`;

/** Au-delà, les sous-tâches closes ne sont plus que comptées. */
const DONE_SHOWN = 6;
const TURNS_SHOWN = 2;

/** Tout ce que le chef reçoit pour un message. Borné, quel que soit l'âge du chantier. */
export function promptFor(c: Chantier, seen: Record<string, Seen>, text: string): string {
  const { goal, state, decisions } = c.sheet;
  const of = (s: Sub): Seen => seen[s.id] ?? { state: "done", line: "" };
  const closed = c.subs.filter((s) => of(s).state === "done");
  const hidden = new Set(closed.slice(0, Math.max(0, closed.length - DONE_SHOWN)).map((s) => s.id));
  const subs = c.subs
    .filter((s) => !hidden.has(s.id))
    .map((s) => {
      const { state, line: said } = of(s);
      const kind = s.kind === "process" ? "process" : "conversation";
      return `- [${s.id}] ${s.title} (${kind}) : ${WORD[state]}${said ? `. ${line(said, 300)}` : ""}`;
    });
  if (hidden.size) subs.push(`- et ${hidden.size} plus anciennes, terminées`);
  const past = c.turns
    .filter((t) => t.reply !== undefined)
    .slice(-TURNS_SHOWN)
    .map((t) => `Humain : ${clip(t.text, 600)}\n\nToi : ${t.failed ? "(ta réponse a échoué)" : clip(t.reply ?? "", 1000)}`);
  return [
    RULES,
    `# Chantier : ${c.title}`,
    `## But\n${goal}`,
    `## État actuel\n${state || "(rien d'écrit)"}`,
    `## Décisions\n${decisions.map((d) => `- ${d}`).join("\n") || "(aucune)"}`,
    `## Sous-tâches\n${subs.join("\n") || "(aucune)"}`,
    ...(past.length ? [`## Derniers échanges\n${past.join("\n\n")}`] : []),
    `## Message de l'humain\n${text}`,
  ].join("\n\n");
}

/** La consigne d'une conversation ouverte par le chef. */
export const briefFor = (c: Chantier, brief: string): string =>
  `Cette conversation est une sous-tâche du chantier « ${c.title} », ouverte par son chef de chantier.\nBut du chantier : ${line(c.sheet.goal, LIMITS.goal)}\n\nFais ce qui suit, et rien d'autre du chantier. Ton dernier message sera relu par le chef : finis par un compte rendu court de ce qui est fait, de ce qui a changé et de ce qui reste.\n\n${brief}`;
