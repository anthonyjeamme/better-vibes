import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export interface Limit {
  kind: string;
  group: string;
  percent: number;
  severity: string;
  resetsAt: string;
  scope: string | null;
}

export interface Plan {
  tier: string;
  limits: Limit[];
  unavailable: string | null;
}

/**
 * Ce qu'il reste du forfait, lu une fois pour toute l'application.
 *
 * **Le quota est de la situation, pas de la mesure.** La distinction commande
 * tout le reste : le *coût* dit ce qu'on a dépensé et n'a rien à faire hors de
 * sa modale — affiché en permanence il deviendrait un score, ce que la charte
 * §4 refuse. Le quota, lui, dit ce qu'il reste avant de ne plus pouvoir
 * travailler. C'est un état du monde au même titre que « l'API est arrêtée »
 * ou « le port 3000 est pris » (§3), et ça a donc sa place sous les yeux.
 *
 * D'où ce petit magasin plutôt qu'un appel par composant : le panneau latéral
 * de chaque fenêtre et la modale regardent la même chose, et une même chose ne
 * se demande qu'une fois.
 */
let cached: Plan | null = null;
let at = 0;
let inflight: Promise<Plan> | null = null;
const listeners = new Set<(p: Plan) => void>();

/**
 * Un quota bouge à l'échelle de l'heure : le relire plus souvent coûterait un
 * appel réseau pour rien. On ne **sonde** jamais non plus — pas de minuterie :
 * on relit quand quelqu'un regarde, ce qui est exactement quand ça compte.
 */
const FRESH = 60_000;

export function readPlan(force = false): Promise<Plan> {
  if (!force && cached && Date.now() - at < FRESH) return Promise.resolve(cached);
  if (inflight) return inflight;

  inflight = invoke<Plan>("plan_read")
    .catch(
      (): Plan => ({ tier: "", limits: [], unavailable: "lecture impossible" })
    )
    .then((p) => {
      cached = p;
      at = Date.now();
      inflight = null;
      listeners.forEach((fn) => fn(p));
      return p;
    });
  return inflight;
}

/** `null` tant qu'on n'a jamais rien lu — pas encore de réponse, pas d'échec. */
export function usePlan(): Plan | null {
  const [plan, setPlan] = useState<Plan | null>(cached);

  useEffect(() => {
    listeners.add(setPlan);
    void readPlan();
    return () => {
      listeners.delete(setPlan);
    };
  }, []);

  return plan;
}

/** Les noms du service, dits en français. Long pour la modale, court pour le
 *  panneau latéral — le même fait n'a pas la même place selon l'endroit. */
export const LIMIT_LABELS: Record<string, [long: string, short: string]> = {
  session: ["Session actuelle", "Session"],
  weekly_all: ["Tous les modèles", "Semaine"],
  weekly_scoped: ["Par modèle", "Modèle"],
};

export function limitName(l: Limit, short = false): string {
  if (l.scope) return l.scope;
  const pair = LIMIT_LABELS[l.kind];
  return pair ? pair[short ? 1 : 0] : l.kind;
}

/**
 * « dans 3 h 48 min » plutôt qu'une date.
 *
 * Ce qu'on veut savoir d'un quota, c'est **quand il repart**, et à l'échelle
 * d'une session ça se compte en heures. Au-delà d'un jour la durée cesse
 * d'être parlante et la date reprend la main.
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
