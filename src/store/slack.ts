import { acp } from "../acp";
import { prefs } from "./prefs";
import { MACHINE_ID, remote } from "./remote";

/**
 * **Slack**, côté poste.
 *
 * Un message dans le canal d'une app Slack ouvre une conversation sur ce poste
 * — par le même chemin qu'un fil ouvert depuis le téléphone (`requests`, voir
 * `bridge.ts`). La fonction `supabase/functions/slack` l'y dépose, et retient
 * quel fil Slack va avec quelle conversation (`slack_threads`).
 *
 * Ici, le retour : à la fin de chaque tour d'une de ces conversations, le
 * dernier message de l'agent — ce qu'il a écrit après son dernier outil — part
 * en réponse dans le fil. C'est la fonction qui poste : le bot token ne
 * redescend pas sur le poste.
 */

export interface SlackLink {
  id: string;
  local_id: string;
  created_at: string;
}

const machine = () => prefs.get(MACHINE_ID) ?? "";

export const slackLinks = {
  url: (id: string) => `${remote.url()}/functions/v1/slack?l=${id}`,

  async get(projectId: string): Promise<SlackLink | null> {
    const c = remote.client();
    const m = machine();
    if (!c || !m) return null;
    const r = await c
      .from("slack_links")
      .select("id,local_id,created_at")
      .eq("machine_id", m)
      .eq("local_id", projectId)
      .maybeSingle();
    // Sans `supabase/slack.sql`, la table n'existe pas : pas de lien.
    if (r.error) console.warn("[slack]", r.error.message);
    return (r.data as SlackLink | null) ?? null;
  },

  async set(projectId: string, signingSecret: string, botToken: string): Promise<SlackLink> {
    const c = remote.client();
    const m = machine();
    if (!c || !m) throw new Error("Pas connecté.");
    const r = await c
      .from("slack_links")
      .upsert(
        {
          machine_id: m,
          local_id: projectId,
          signing_secret: signingSecret.trim(),
          bot_token: botToken.trim(),
        },
        { onConflict: "machine_id,local_id" }
      )
      .select("id,local_id,created_at")
      .single();
    if (r.error) throw new Error(r.error.message);
    return r.data as SlackLink;
  },

  async remove(id: string) {
    const r = await remote.client()?.from("slack_links").delete().eq("id", id);
    if (r?.error) throw new Error(r.error.message);
  },
};

/** Le fil Slack d'une conversation, ou `null`. Retenu : une conversation ne
 *  change pas de fil, et son fil existe avant elle. */
const threads = new Map<string, string | null>();
async function threadOf(conversation: string): Promise<string | null> {
  if (threads.has(conversation)) return threads.get(conversation)!;
  const c = remote.client();
  const m = machine();
  if (!c || !m) return null;
  const r = await c
    .from("slack_threads")
    .select("id")
    .eq("machine_id", m)
    .eq("conversation", conversation)
    .maybeSingle();
  // Une erreur (table absente, réseau) ne se retient pas.
  if (r.error) return null;
  const id = (r.data as { id: string } | null)?.id ?? null;
  threads.set(conversation, id);
  return id;
}

/** Ce que l'agent écrit depuis son dernier outil, par conversation. */
const last = new Map<string, string>();
/** Un outil est passé : le prochain morceau de texte ouvre un nouveau message. */
const cut = new Set<string>();

async function send(conversation: string, text: string) {
  const thread = await threadOf(conversation);
  const c = remote.client();
  if (!thread || !c) return;
  const r = await c.functions.invoke("slack", { body: { reply: { thread, text } } });
  if (r.error) console.warn("[slack] reply", r.error.message);
}

/** Appelé une fois, par la fenêtre qui porte le pont (`startBridge`). */
export function startSlack() {
  void acp.onTurnStart((conversation) => {
    last.set(conversation, "");
    cut.delete(conversation);
  });
  void acp.onNotification((conversation, n) => {
    const u = n.params.update as
      | { sessionUpdate?: string; content?: { text?: string } }
      | undefined;
    if (u?.sessionUpdate === "tool_call") cut.add(conversation);
    if (u?.sessionUpdate !== "agent_message_chunk" || !u.content?.text) return;
    const before = cut.has(conversation) ? "" : (last.get(conversation) ?? "");
    cut.delete(conversation);
    last.set(conversation, before + u.content.text);
  });
  void acp.onTurnEnd((conversation, t) => {
    const said = (last.get(conversation) ?? "").trim();
    last.delete(conversation);
    cut.delete(conversation);
    const text = said || (t.ok ? "" : "⚠️ Le tour s'est arrêté sur une erreur, sans réponse.");
    if (text) void send(conversation, text);
  });
}
