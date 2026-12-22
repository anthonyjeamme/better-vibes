import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";

/**
 * L'activité d'un tour, dite au téléphone par un Broadcast Realtime privé —
 * sans écrire dans la base (`supabase/activity.sql`).
 *
 * Un canal par projet, `activity:<id du projet dans la base>`, ouvert à la
 * première étape et gardé : un tour en appelle des dizaines. Le message ne
 * porte que les étapes, quelques centaines d'octets, là où chaque réécriture
 * de `conversations.activity` envoyait la ligne entière, fil compris.
 *
 * Un message qui ne part pas n'est pas grave : la prochaine étape le remplace,
 * et l'état du fil (en cours, prêt) reste écrit dans la base.
 */

export interface CastStep {
  title: string;
  done: boolean;
}

export const ACTIVITY_EVENT = "steps";

const channels = new Map<string, { client: SupabaseClient; channel: RealtimeChannel; joined: Promise<boolean> }>();

function channelFor(c: SupabaseClient, project: string) {
  const known = channels.get(project);
  if (known && known.client === c) return known;
  if (known) void known.channel.unsubscribe();
  const channel = c.channel(`activity:${project}`, {
    config: { private: true, broadcast: { self: false, ack: false } },
  });
  const joined = new Promise<boolean>((resolve) => {
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") resolve(true);
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        resolve(false);
        // Refusé ou coupé : on le rouvrira à la prochaine étape.
        if (channels.get(project)?.channel === channel) channels.delete(project);
      }
    });
  });
  const entry = { client: c, channel, joined };
  channels.set(project, entry);
  return entry;
}

/** Dit les étapes d'une conversation (`null` : le tour est fini). */
export async function castActivity(
  c: SupabaseClient,
  project: string,
  conversation: string,
  steps: CastStep[] | null
): Promise<void> {
  try {
    const { channel, joined } = channelFor(c, project);
    if (!(await joined)) return;
    await channel.send({ type: "broadcast", event: ACTIVITY_EVENT, payload: { conversation, steps } });
  } catch (e) {
    console.warn("[activité]", e);
  }
}

/** Tout fermer : la session a changé de compte, ou s'est perdue. */
export function closeActivity() {
  for (const { channel } of channels.values()) void channel.unsubscribe();
  channels.clear();
}
