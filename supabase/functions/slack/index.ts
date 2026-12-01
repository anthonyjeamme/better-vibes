// Slack ↔ un poste. Deux appelants :
//
// - **Slack** (Events API), sur `?l=<id du lien>` : un message du canal ouvre
//   une conversation sur le poste, ou s'ajoute à celle de son fil. Signé avec
//   le signing secret du lien — c'est la seule preuve qu'on demande.
// - **Le poste**, avec la session de l'humain : `{ reply: { thread, text } }`
//   poste la réponse de l'agent dans le fil Slack, avec le bot token du lien.
//
// Déployé sans vérification de JWT — Slack n'a pas de compte :
//
//   supabase functions deploy slack --no-verify-jwt
//
// Voir `supabase/slack.sql`.

import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

/** Slack refuse au-delà de 40 000 caractères. */
const SLACK_MAX = 39_000;
/** Une signature plus vieille que ça est un rejeu. */
const SKEW_S = 5 * 60;

/** Le poste appelle depuis sa fenêtre : une page, pour le navigateur. */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
};

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });

async function hmac(secret: string, text: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Le texte d'un message Slack, rendu lisible : Slack échappe `& < >`. */
const unslack = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Le Markdown de l'agent, dans le dialecte de Slack (mrkdwn). */
function toSlack(md: string) {
  const blocks = md.split(/(```[\s\S]*?```)/g);
  return blocks
    .map((b, i) => {
      if (i % 2) return b.replace(/^```[^\n]*\n/, "```\n");
      return b
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/__(.+?)__/g, "*$1*")
        .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "<$2|$1>")
        .replace(/^(\s*)[-*]\s+/gm, "$1• ");
    })
    .join("");
}

async function postToSlack(token: string, channel: string, thread_ts: string, text: string) {
  const r = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ channel, thread_ts, text: text.slice(0, SLACK_MAX) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`slack: ${j.error ?? r.status}`);
}

// ─── Le poste : une réponse à poster ─────────────────────────────────────────

async function fromMachine(req: Request, body: { reply?: { thread?: string; text?: string } }) {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^bearer\s+/i, "");
  const user = await db.auth.getUser(jwt);
  if (user.error || !user.data.user) return reply(401, { error: "not signed in" });
  const { thread, text } = body.reply ?? {};
  if (!thread || !text?.trim()) return reply(400, { error: "thread and text" });

  const t = await db
    .from("slack_threads")
    .select("channel,thread_ts,link_id")
    .eq("id", thread)
    .eq("user_id", user.data.user.id)
    .maybeSingle();
  if (!t.data) return reply(404, { error: "unknown thread" });
  const l = await db.from("slack_links").select("bot_token").eq("id", t.data.link_id).maybeSingle();
  if (!l.data) return reply(404, { error: "unknown link" });

  try {
    await postToSlack(l.data.bot_token, t.data.channel, t.data.thread_ts, toSlack(text));
  } catch (e) {
    return reply(502, { error: String(e) });
  }
  return reply(200, { ok: true });
}

// ─── Slack : un message du canal ─────────────────────────────────────────────

interface SlackEvent {
  type?: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  text?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
}

/** Ce qui est écrit par quelqu'un. Le reste — édition, suppression, bot, et
 *  nos propres réponses — ne lance rien. */
const PEOPLE = new Set([undefined, "thread_broadcast", "file_share"]);

async function fromSlack(req: Request, url: URL, raw: string) {
  const id = url.searchParams.get("l") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return reply(404, { error: "unknown link" });
  const link = await db
    .from("slack_links")
    .select("id,user_id,machine_id,local_id,signing_secret")
    .eq("id", id)
    .maybeSingle();
  if (!link.data) return reply(404, { error: "unknown link" });
  const L = link.data;

  const ts = req.headers.get("x-slack-request-timestamp") ?? "";
  const sig = req.headers.get("x-slack-signature") ?? "";
  if (Math.abs(Date.now() / 1000 - Number(ts)) > SKEW_S) return reply(401, { error: "stale" });
  if (!same(sig, `v0=${await hmac(L.signing_secret, `v0:${ts}:${raw}`)}`))
    return reply(401, { error: "bad signature" });

  const body = JSON.parse(raw);
  if (body.type === "url_verification") return reply(200, { challenge: body.challenge });
  // Slack renvoie ce qu'on a tardé à acquitter : le premier envoi a déjà été
  // traité, le rejouer ouvrirait une deuxième conversation.
  if (req.headers.get("x-slack-retry-num")) return reply(200, { ok: true });
  if (body.type !== "event_callback") return reply(200, { ok: true });

  const e = (body.event ?? {}) as SlackEvent;
  if (e.type !== "message" || e.bot_id || !PEOPLE.has(e.subtype)) return reply(200, { ok: true });
  const text = unslack(e.text ?? "").trim();
  if (!text || !e.channel || !e.ts) return reply(200, { ok: true });

  const project = await db
    .from("projects")
    .select("id")
    .eq("machine_id", L.machine_id)
    .eq("local_id", L.local_id)
    .maybeSingle();
  // Le projet n'a plus l'accès téléphone : le poste n'écoute pas.
  if (!project.data) return reply(200, { ok: true });

  const root = e.thread_ts ?? e.ts;
  const known = await db
    .from("slack_threads")
    .select("conversation")
    .eq("link_id", L.id)
    .eq("channel", e.channel)
    .eq("thread_ts", root)
    .maybeSingle();

  if (known.data) {
    const conv = await db
      .from("conversations")
      .select("id")
      .eq("project_id", project.data.id)
      .eq("local_id", known.data.conversation)
      .maybeSingle();
    // Le poste n'a pas encore ouvert la conversation du premier message.
    if (!conv.data) return reply(200, { ok: true });
    await db.from("requests").insert({
      user_id: L.user_id,
      project_id: project.data.id,
      conversation_id: conv.data.id,
      kind: "message",
      payload: { text: `${text}\n\n— <@${e.user}> sur Slack` },
    });
    return reply(200, { ok: true });
  }

  // Un nouveau fil : une nouvelle conversation, que le poste ouvre comme
  // depuis le téléphone. Son id vient d'ici pour qu'on retrouve le fil.
  const conversation = `c${Date.now().toString(36)}s`;
  const ins = await db.from("slack_threads").insert({
    user_id: L.user_id,
    link_id: L.id,
    machine_id: L.machine_id,
    channel: e.channel,
    thread_ts: root,
    conversation,
  });
  if (ins.error) return reply(200, { ok: true });
  await db.from("requests").insert({
    user_id: L.user_id,
    project_id: project.data.id,
    kind: "message",
    payload: {
      fresh: true,
      id: conversation,
      text:
        `${text}\n\n— Demande de <@${e.user}> sur Slack. Ton dernier message de chaque tour ` +
        `part tel quel en réponse dans le fil Slack : c'est lui que cette personne lira.`,
    },
  });
  return reply(200, { ok: true });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "POST" });
  const url = new URL(req.url);
  const raw = await req.text();
  if (req.headers.get("x-slack-signature")) return fromSlack(req, url, raw);
  try {
    return await fromMachine(req, JSON.parse(raw));
  } catch {
    return reply(400, { error: "bad request" });
  }
});
