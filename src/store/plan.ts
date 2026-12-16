import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export interface Limit {
  kind: string;
  group: string;
  /** Absent quand le fournisseur n'a dit qu'un état (« proche », « atteinte »). */
  percent: number | null;
  severity: string;
  resetsAt: string;
  scope: string | null;
  /** `claude` ou `codex` : chaque fournisseur a son forfait. */
  provider?: string;
}

export interface Plan {
  tier: string;
  limits: Limit[];
  unavailable: string | null;
}

/**
 * What's left of the plan, read once for the whole application.
 *
 * **A quota is situation, not measurement.** The distinction drives everything
 * else: *cost* says what has been spent and has no business outside its modal
 * — shown permanently it would become a score, which charter §4 refuses. A
 * quota says what is left before work stops. It's a state of the world in the
 * same way as “the API is stopped” or “port 3000 is taken” (§3), so it belongs
 * in plain sight.
 *
 * Hence this small store rather than one call per component: each window's side
 * panel and the modal look at the same thing, and one thing is asked for once.
 */
let cached: Plan | null = null;
let at = 0;
let inflight: Promise<Plan> | null = null;
const listeners = new Set<(p: Plan) => void>();

/**
 * A quota moves on the scale of an hour: re-reading it more often would cost a
 * network call for nothing. We never **poll** either — no timer: we re-read
 * when someone looks, which is exactly when it matters.
 */
const FRESH = 60_000;

/**
 * **Un échec de lecture n'efface pas ce qu'on savait.**
 *
 * Un forfait sans limites qui devient le cache et part à tous les abonnés,
 * c'est un panneau qui disparaît — et voir le bloc s'évanouir en emportant le
 * bouton qui aurait permis de réessayer est le pire des trois résultats
 * possibles : pire que l'ancienne valeur, pire qu'un message d'erreur.
 *
 * Une lecture ratée est un **état**, pas une raison de jeter des données. On
 * garde donc les derniers chiffres connus et on marque qu'ils n'ont pas pu
 * être rafraîchis ; le vide n'est rendu que si l'on n'a jamais rien eu.
 *
 * **La règle porte sur la réponse, pas sur la promesse.** Elle ne vivait que
 * dans le `catch`, or `plan_read` ne rejette jamais : jeton expiré, Anthropic
 * injoignable, réponse inattendue — côté Rust tout cela **réussit** et rend un
 * forfait vide avec son motif. Le repli ne s'appliquait donc à aucun des cas
 * pour lesquels il avait été écrit, et comme un tour qui se termine force une
 * relecture, le panneau sautait au moindre hoquet réseau.
 *
 * Le palier vient du disque et reste lisible même en échec : on prend le frais
 * quand il dit quelque chose, l'ancien sinon.
 */
function keeping(fresh: Plan): Plan {
  if (fresh.limits.length > 0 || !cached || cached.limits.length === 0) return fresh;
  return {
    tier: fresh.tier || cached.tier,
    limits: cached.limits,
    unavailable: fresh.unavailable ?? "unreadable",
  };
}

/**
 * `refresh` va chercher des chiffres frais (le bouton) : Codex sans tour, Claude
 * par un « OK » sur son modèle le moins cher. Sans lui, on relit ce que les
 * tours ont rapporté en passant — c'est ce qu'une fin de tour demande.
 */
export function readPlan(force = false, refresh = false): Promise<Plan> {
  if (!force && cached && Date.now() - at < FRESH) return Promise.resolve(cached);
  if (inflight) return inflight;

  inflight = invoke<Plan>("plan_read", { refresh })
    .catch((): Plan => ({ tier: "", limits: [], unavailable: "unreadable" }))
    .then((fresh) => {
      const p = keeping(fresh);
      cached = p;
      at = Date.now();
      inflight = null;
      listeners.forEach((fn) => fn(p));
      return p;
    });
  return inflight;
}

/**
 * A turn just ended: what we hold is **known** stale.
 *
 * The one moment when we can be sure the number moved, and until now the only
 * way to see it was to go and press a button. Reading the plan when a turn
 * finishes is the whole trigger — no timer, still no polling, just the one
 * event that changes the answer.
 *
 * Not `readPlan(true)` on the spot, though. Several conversations can finish
 * within a few seconds of each other, and each would be its own network call
 * for a figure that moves on the scale of an hour. We wait a beat and read once
 * for all of them; anyone subscribed is served by the same answer.
 */
let soon: number | undefined;
const SETTLE = 3_000;

export function planSpent(): void {
  if (soon !== undefined) return;
  soon = window.setTimeout(() => {
    soon = undefined;
    void readPlan(true);
  }, SETTLE);
}

/**
 * **Jamais « chargement » quand on a déjà su.** Les derniers chiffres lus
 * restent sur le disque (côté Rust) : on les pose tout de suite, sans réseau,
 * et la vraie lecture les remplace quand elle revient. `at` reste à zéro pour
 * que cette lecture ait bien lieu.
 */
const early = invoke<Plan | null>("plan_cached")
  .then((p) => {
    if (!p || cached) return;
    cached = p;
    listeners.forEach((fn) => fn(p));
  })
  .catch(() => {});

/** `null` while we've never read anything — no answer yet, not a failure. */
export function usePlan(): Plan | null {
  const [plan, setPlan] = useState<Plan | null>(cached);

  useEffect(() => {
    listeners.add(setPlan);
    if (cached) setPlan(cached);
    void early.then(() => readPlan());
    return () => {
      listeners.delete(setPlan);
    };
  }, []);

  return plan;
}

/**
 * The service's own names, said in the reader's language.
 *
 * Long for the modal, short for the side panel — the same fact doesn't get the
 * same room in a three-hundred-pixel column. Both live side by side so they
 * can't drift apart.
 */
const LIMIT_KEYS: Record<string, [long: string, short: string]> = {
  session: ["plan.session", "plan.sessionShort"],
  weekly_all: ["plan.weekly", "plan.weeklyShort"],
  weekly_scoped: ["plan.scoped", "plan.scopedShort"],
};

export function limitName(
  l: Limit,
  short = false,
  t: (k: string) => string = (k) => k
): string {
  // A scope carries its own name — “Opus” — and it isn't ours to translate.
  const pair = LIMIT_KEYS[l.kind];
  const name = l.scope ?? (pair ? t(pair[short ? 1 : 0]) : l.kind);
  // Deux forfaits côte à côte : on dit à qui est chaque limite.
  const who = l.provider === "codex" ? "Codex" : l.provider === "claude" ? "Claude" : "";
  return who ? `${who} · ${name}` : name;
}

/**
 * “in 3 h 48 min” rather than a date.
 *
 * What you want to know about a quota is **when it starts over**, and on the
 * scale of a session that's counted in hours. Past a day the duration stops
 * being meaningful and the date takes over.
 */
export function until(iso: string): string {
  const stamp = new Date(iso).getTime();
  if (!Number.isFinite(stamp)) return "";
  const min = Math.round((stamp - Date.now()) / 60000);
  if (min <= 0) return "imminent";
  if (min < 60) return `dans ${min} min`;
  if (min < 24 * 60) {
    const h = Math.floor(min / 60);
    return `dans ${h} h${min % 60 ? ` ${min % 60} min` : ""}`;
  }
  return new Date(stamp).toLocaleString("fr-FR", {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}
