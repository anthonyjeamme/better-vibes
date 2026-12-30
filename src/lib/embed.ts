/**
 * **Une page vivante dans un message** : lire le bloc que l'agent a écrit.
 *
 *     ```embed
 *     {"title": "Tarifs", "path": "/tarifs", "width": 390, "needs": ["web"]}
 *     ```
 *
 * Un bloc dans le texte plutôt qu'un outil : il reste à sa place dans le fil,
 * il est gardé avec lui, et il arrive au téléphone sans un canal de plus.
 * Pur : rien ici ne sonde ni ne lance. Format entier : `docs/embeds.md`.
 *
 * Copié tel quel dans `mobile/src/embed.ts` — `scripts/try-embed.ts` vérifie que
 * les deux sont identiques.
 */

/** Une dépendance : une seule de ces formes à la fois, ou un port seul. */
export interface Need {
  /** Un service de `services.json`. */
  service?: string;
  /** Le serveur du worktree d'une tâche de process. */
  process?: string;
  /** Un serveur de circonstance, lancé par `run_start`. */
  command?: string;
  dir?: string;
  port?: number;
  name?: string;
}

export interface Embed {
  title: string;
  /** Une adresse entière, ou vide : la page est servie par `needs[0]`. */
  url: string;
  path: string;
  width?: number;
  height?: number;
  needs: Need[];
  /** Le compte du coffre avec lequel s'y connecter (bloc `tester` seulement). */
  account: string;
  /** L'identité du navigateur où l'ouvrir (bloc `tester` seulement). */
  identity: string;
  /** Le profil temporaire préparé par l'agent, par son identifiant (bloc `tester` seulement). */
  profile: string;
}

/** Pourquoi un bloc ne se lit pas. L'écran en fait une phrase. */
export type Bad = "json" | "empty" | "need" | "url";

const LOCAL = /^(localhost|127\.0\.0\.1)$/;

function size(v: unknown, min: number, max: number): number | undefined {
  const n = Number(v);
  return v != null && Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : undefined;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function readNeed(v: unknown): Need | null {
  if (typeof v === "string") return v.trim() ? { service: v.trim() } : null;
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const port = Number(o.port);
  const need: Need = {};
  if (text(o.name)) need.name = text(o.name);
  if (Number.isInteger(port) && port > 0 && port < 65536) need.port = port;
  if (text(o.service)) return { ...need, service: text(o.service) };
  if (text(o.process)) return { ...need, process: text(o.process) };
  if (text(o.command)) return { ...need, command: text(o.command), dir: text(o.dir) };
  return need.port ? need : null;
}

export function readEmbed(source: string): Embed | Bad {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(source);
  } catch {
    return "json";
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return "json";

  const list = o.needs == null ? [] : Array.isArray(o.needs) ? o.needs : [o.needs];
  const needs: Need[] = [];
  for (const n of list) {
    const need = readNeed(n);
    if (!need) return "need";
    needs.push(need);
  }

  let url = text(o.url);
  let path = text(o.path);
  if (url) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return "url";
    }
    if (LOCAL.test(u.hostname) && u.protocol === "http:") {
      // Une adresse de ce poste sans dépendance : son port en est une. On ne
      // saura pas le lancer, mais on saura dire qu'il ne répond pas.
      if (!needs.length) {
        needs.push({ port: Number(u.port) || 80 });
        path = u.pathname + u.search + u.hash;
        url = "";
      }
    } else if (u.protocol !== "https:") {
      return "url";
    }
  }
  if (!url && !needs.length) return "empty";
  if (!path.startsWith("/")) path = `/${path}`;

  return {
    title: text(o.title),
    url,
    path,
    width: size(o.width, 200, 3840),
    height: size(o.height, 120, 2000),
    needs,
    account: text(o.account),
    identity: text(o.identity),
    profile: text(o.profile),
  };
}

/** L'état d'une dépendance, tel que le poste le rend (`src-tauri/src/embed.rs`). */
export interface NeedState {
  name: string;
  state: "ready" | "starting" | "down" | "missing";
  foreign: boolean;
  url: string | null;
  lan: string | null;
  command: string;
  code: number | null;
  tail: string[];
}

/**
 * L'adresse à montrer, ou `null` si la première dépendance n'en a pas.
 *
 * `new URL(path, base)` laisserait `//ailleurs.com` changer d'hôte : on colle.
 */
export function pageOf(e: Embed, states: NeedState[], lan = false): string | null {
  if (e.url) return e.url;
  const base = lan ? states[0]?.lan : states[0]?.url;
  return base ? base + e.path : null;
}

/** Une page de ce poste, donc pas joignable d'ailleurs par son adresse. */
export function isLocal(e: Embed): boolean {
  return !e.url || LOCAL.test(new URL(e.url).hostname);
}
