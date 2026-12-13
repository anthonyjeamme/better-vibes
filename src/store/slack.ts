import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { agentIpc } from "../agentIpc";
import { inbox } from "./inbox";
import { prefs } from "./prefs";
import { MACHINE_ID, remote } from "./remote";

/**
 * **Slack**, côté poste.
 *
 * Un message dans le canal d'une app Slack devient une demande de l'inbox du
 * projet, **qui part seule** : la fonction `supabase/functions/slack` la crée
 * et dépose son texte dans `requests` ; le pont l'envoie à l'agent sur le fil
 * de la demande (`bridge.ts`, `toInbox`). Pas d'onglet : on l'ouvre depuis la
 * liste de l'inbox. `slack_threads` retient quel fil Slack va avec quelle
 * demande.
 *
 * Ici, le retour : l'agent écrit dans le fil Slack par son outil. C'est la
 * fonction qui poste : le bot token ne redescend pas sur le poste.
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

  /** `slack = on` dans les réglages du projet : c'est ce qui donne à ses
   *  agents l'outil `slack_reply` (`mcp.rs`). */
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
    await invoke("settings_write", { projectId, key: "slack", value: "on" });
    return r.data as SlackLink;
  },

  async remove(projectId: string, id: string) {
    const r = await remote.client()?.from("slack_links").delete().eq("id", id);
    if (r?.error) throw new Error(r.error.message);
    await invoke("settings_write", { projectId, key: "slack", value: "" });
  },
};

/** Le fil Slack d'une conversation, ou `null`. Retenu : une conversation ne
 *  change pas de fil, et son fil existe avant elle. */
const threads = new Map<string, string | null>();
async function threadOf(conversation: string): Promise<string | null> {
  if (threads.get(conversation)) return threads.get(conversation)!;
  const c = remote.client();
  const m = machine();
  if (!c || !m) return null;
  const r = await c
    .from("slack_threads")
    .select("id")
    .eq("machine_id", m)
    .eq("conversation", conversation)
    .maybeSingle();
  if (r.error) return null;
  const id = (r.data as { id: string } | null)?.id ?? null;
  if (id) threads.set(conversation, id);
  return id;
}

async function reply(conversation: string, text: string): Promise<string> {
  const thread = await threadOf(conversation);
  if (!thread) throw new Error("Cette conversation ne vient pas de Slack : il n'y a pas de fil où répondre.");
  const c = remote.client();
  if (!c) throw new Error("Pas connecté.");
  const r = await c.functions.invoke("slack", { body: { reply: { thread, text } } });
  if (r.error) throw new Error(`Slack a refusé : ${r.error.message}`);
  return "Envoyé dans le fil Slack.";
}

/** Les fils qui ont répondu sur Slack pendant leur tour. */
const replied = new Set<string>();

/**
 * Appelé une fois, par la fenêtre qui porte le pont (`startBridge`).
 *
 * L'agent répond par son outil `slack_reply` (côté Rust), qu'on prend ici.
 * Rien ne part tout seul en fin de tour : ce qu'il écrit dans le fil reste sur
 * le poste. Une demande de l'inbox à laquelle il a répondu quitte la liste à
 * la fin de son tour ; un nouveau message dans le fil Slack l'y ramène (c'est
 * la fonction qui la repasse « en cours »).
 */
export function startSlack() {
  void listen<{ replyId: number; conversation: string; text: string }>(
    "slack://reply",
    async (e) => {
      const { replyId, conversation, text } = e.payload;
      const out = await reply(conversation, text)
        .then((text) => {
          replied.add(conversation);
          return { ok: true, text };
        })
        .catch((err) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }));
      await invoke("mcp_reply", { id: replyId, text: JSON.stringify(out) });
    }
  );
  void agentIpc.onTurnEnd((conversation) => {
    if (!replied.delete(conversation)) return;
    if (conversation.startsWith("inbox:")) {
      void inbox.done(conversation.slice("inbox:".length)).catch((e) =>
        console.warn("[slack] done", e)
      );
    }
  });
}
