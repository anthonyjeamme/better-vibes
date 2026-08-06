import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { COMPACT, peek, streamOf } from "./acpStream";

/**
 * Compacter un fil resté silencieux, **avant qu'il ne refroidisse**.
 *
 * Mesuré sur une semaine de travail : 39 reprises à froid, 17,3 millions de
 * jetons réécrits, 8 % de la facture. Et la moitié venait de pauses de moins
 * de quatre heures — le va-et-vient entre trois projets, pas les nuits.
 *
 * L'arithmétique, sur un fil de 600 000 : compacter à chaud coûte sa lecture,
 * soit un dixième ; reprendre à froid coûte sa réécriture, soit le double.
 * Six fois moins, et le compactage réarme l'heure au passage — sur une pause
 * courte, le fil ne refroidit alors même plus.
 *
 * **Seulement les fils dont le moteur est vivant.** Un fil sans processus n'a
 * plus de cache à sauver côté serveur qu'on puisse atteindre à bas prix : le
 * compacter demanderait d'abord un `session/load`, c'est-à-dire la réécriture
 * complète qu'on cherche justement à éviter. On paierait le mal pour éviter le
 * mal. Ceux-là attendent qu'on leur parle, et c'est très bien : à ce
 * moment-là, la réécriture est due de toute façon.
 *
 * **Rien ne se déclenche pendant un tour**, ni sur un fil qui a de quoi dire.
 * Couper la parole à un agent qui travaille pour lui faire écrire un résumé,
 * c'est perdre le tour et le résumé.
 */
export function useAutoCompact(projectId: string) {
  useEffect(() => {
    if (!projectId) return;
    const id = setInterval(() => void sweep(projectId), TICK);
    // Pas de passage immédiat : on vient d'ouvrir la fenêtre, tous les fils
    // paraissent inactifs depuis leur dernier tour d'hier, et on compacterait
    // tout d'un coup au démarrage — au pire moment, celui où l'on veut lire.
    return () => clearInterval(id);
  }, [projectId]);
}

/** Une minute. La décision se prend en minutes, la mesurer plus fin est du bruit. */
const TICK = 60_000;

/** Ce que le réglage vaut quand il est allumé sans qu'on ait choisi de chiffre. */
export const IDLE_DEFAULT = 50;
export const FLOOR_DEFAULT = 200_000;

interface Conv {
  id: string;
  kind: string;
  pending: boolean;
  keep: boolean;
}

/**
 * Un passage : qui a le droit, qui a besoin, qui peut maintenant.
 *
 * Relire les réglages à chaque tour plutôt que les mémoriser : c'est un petit
 * fichier, et un réglage changé doit valoir tout de suite — sinon on le
 * modifie, rien ne bouge, et on croit qu'il ne marche pas.
 */
async function sweep(projectId: string) {
  const s = await invoke<Record<string, string>>("settings_read", { projectId })
    .catch(() => null);
  if (!s) return;

  const idle = Number(s.compactIdle ?? 0);
  if (!Number.isFinite(idle) || idle <= 0) return;
  const floor = Number(s.compactFloor ?? 0) || FLOOR_DEFAULT;
  const notes = (s.compactNotes ?? "").trim();

  const list = await invoke<Conv[]>("conversations_list", { projectId })
    .catch(() => null);
  if (!list) return;

  const now = Date.now();
  for (const c of list) {
    if (c.kind || c.pending || c.keep) continue;
    if (running.has(c.id)) continue;

    const st = peek(c.id);
    // Vivant, libre, et sans rien en attente : les trois conditions d'un fil à
    // qui on peut parler sans rien lui prendre.
    if (st.status !== "ready" || st.inFlight > 0 || st.queued.length > 0) continue;

    const { used = 0, at = 0 } = st.usage;
    if (used < floor) continue;
    if (!at || now - at < idle * 60_000) continue;

    running.add(c.id);
    void streamOf(c.id)
      .prompt(notes ? `${COMPACT} ${notes}` : COMPACT, { command: COMPACT })
      .catch(() => {})
      .finally(() => running.delete(c.id));
  }
}

/**
 * Les fils qu'on vient de lancer en compactage.
 *
 * Le statut passe à `busy` de façon asynchrone : sans ce garde, deux passages
 * rapprochés enverraient deux `/compact` sur le même fil, et le second
 * résumerait le résumé du premier.
 */
const running = new Set<string>();
