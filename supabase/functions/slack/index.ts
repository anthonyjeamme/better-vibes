// Slack ↔ un poste. Deux appelants :
//
// - **Slack** (Events API), sur `?l=<id du lien>` : un message du canal devient
//   une demande de l'inbox du projet, qui part seule vers l'agent ; une réponse
//   dans son fil s'y ajoute. Signé avec le signing secret du lien — c'est la
//   seule preuve qu'on demande. Ses fichiers sont rapatriés (droit `files:read`).
// - **Le poste**, avec la session de l'humain : `{ reply: { thread, text } }`
//   poste ce que l'agent écrit avec son outil `slack_reply`, avec le bot token
//   du lien. Le texte est déjà au format Slack : on n'y touche pas.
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
    await postToSlack(l.data.bot_token, t.data.channel, t.data.thread_ts, text);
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
  files?: { name?: string; mimetype?: string; size?: number; url_private_download?: string }[];
  user_profile?: { display_name?: string; real_name?: string };
}

/** Au-delà, un fichier n'est pas rapatrié : le message le dit à l'agent. */
const FILE_MAX = 20 * 1024 * 1024;

/**
 * Les fichiers joints au message, déposés dans le seau `attachments` sous le
 * dossier du compte — là où le poste prend les images du téléphone
 * (`fetchImages` dans `bridge.ts`), qui les rapatrie dans le projet.
 * Demande le droit `files:read` à l'app Slack.
 */
async function files(e: SlackEvent, token: string, user: string) {
  const paths: string[] = [];
  const skipped: string[] = [];
  for (const f of e.files ?? []) {
    const name = (f.name || "fichier").replace(/[^A-Za-z0-9.-]/g, "-");
    if (!f.url_private_download || (f.size ?? 0) > FILE_MAX) {
      skipped.push(name);
      continue;
    }
    const r = await fetch(f.url_private_download, { headers: { authorization: `Bearer ${token}` } });
    // Sans `files:read`, Slack rend une page de connexion au lieu du fichier.
    if (!r.ok || (r.headers.get("content-type") ?? "").startsWith("text/html")) {
      skipped.push(name);
      continue;
    }
    const path = `${user}/slack-${crypto.randomUUID()}-${name}`;
    const up = await db.storage
      .from("attachments")
      .upload(path, await r.arrayBuffer(), { contentType: f.mimetype ?? "application/octet-stream" });
    if (up.error) skipped.push(name);
    else paths.push(path);
  }
  return { paths, skipped };
}

/** Ce qui est écrit par quelqu'un. Le reste — édition, suppression, bot, et
 *  nos propres réponses — ne lance rien. */
const PEOPLE = new Set([undefined, "thread_broadcast", "file_share"]);

async function fromSlack(req: Request, url: URL, raw: string): Promise<Response> {
  const id = url.searchParams.get("l") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return reply(404, { error: "unknown link" });
  const link = await db
    .from("slack_links")
    .select("id,user_id,machine_id,local_id,signing_secret,bot_token,actor")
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
  if (!e.channel || !e.ts) return reply(200, { ok: true });
  if (!unslack(e.text ?? "").trim() && !e.files?.length) return reply(200, { ok: true });

  // Slack veut sa réponse en moins de 3 s, et rapatrier un fichier peut
  // prendre plus : on acquitte tout de suite, le reste se fait derrière.
  const work = handle(L, { ...e, channel: e.channel, ts: e.ts }).catch((err) => console.error("[slack]", err));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(work);
  else await work;
  return reply(200, { ok: true });
}

interface Link {
  id: string;
  user_id: string;
  machine_id: string;
  local_id: string;
  bot_token: string;
  /** Le compte au nom duquel Slack parle (`slack.sql`). Sans lui, c'est le
   *  compte du poste, comme avant. Avec lui, ce sont ses droits sur le projet
   *  qui comptent : le poste refuse ce qu'il n'a pas le droit d'écrire. */
  actor: string | null;
}

/** L'auteur tamponné sur la demande : le trigger `requests_stamp` le garde. */
const actorOf = (L: Link) => (L.actor ? { actor: L.actor } : {});

/** L'expéditeur « Slack » du projet, dans `inbox_senders` : une demande de
 *  l'inbox en a un. Créé au premier message ; son jeton ne sert à rien (on
 *  passe par la signature de Slack), on n'en garde qu'une empreinte au hasard. */
async function senderOf(L: Link): Promise<string> {
  const found = await db
    .from("inbox_senders")
    .select("id")
    .eq("machine_id", L.machine_id)
    .eq("local_id", L.local_id)
    .eq("name", "Slack")
    .maybeSingle();
  if (found.data) return found.data.id;
  const made = await db
    .from("inbox_senders")
    .insert({
      user_id: L.user_id,
      machine_id: L.machine_id,
      local_id: L.local_id,
      name: "Slack",
      token_hash: crypto.randomUUID() + crypto.randomUUID(),
    })
    .select("id")
    .single();
  if (made.error) throw new Error(`sender: ${made.error.message}`);
  return made.data.id;
}

/** Ce que l'agent lit en tête du premier message d'un fil. */
const BRIEF =
  "Cette demande vient de Slack. La personne ne voit RIEN de ce que tu écris ici : " +
  "elle ne lit que ce que tu envoies avec l'outil `slack_reply`. Réponds-lui avec, " +
  "au format Slack, quand tu as la réponse ou une question — et garde tes messages " +
  "ici au minimum : personne ne les lit. Tu réponds toujours à CETTE personne, " +
  "même quand elle colle le message de quelqu'un d'autre : c'est elle qui te le transmet.";

async function handle(L: Link, e: SlackEvent & { channel: string; ts: string }) {
  const typed = unslack(e.text ?? "").trim();

  const project = await db
    .from("projects")
    .select("id")
    .eq("machine_id", L.machine_id)
    .eq("local_id", L.local_id)
    .maybeSingle();
  // Le projet n'a plus l'accès téléphone : le poste n'écoute pas.
  if (!project.data) return;

  const got = await files(e, L.bot_token, L.user_id);
  const n = got.skipped.length;
  const notes = n
    ? [`(Fichier${n > 1 ? "s" : ""} joint${n > 1 ? "s" : ""} sur Slack mais non récupéré${n > 1 ? "s" : ""} : ${got.skipped.join(", ")}.)`]
    : [];
  const text = [typed || (got.paths.length ? "Fichier envoyé sur Slack." : ""), ...notes]
    .filter(Boolean)
    .join("\n\n");
  const who = e.user_profile?.display_name || e.user_profile?.real_name || "";
  const signed = `${text}\n\n— ${who || `<@${e.user}>`} sur Slack`;
  const images = got.paths.length ? { images: got.paths } : {};

  const root = e.thread_ts ?? e.ts;
  const known = await db
    .from("slack_threads")
    .select("conversation")
    .eq("link_id", L.id)
    .eq("channel", e.channel)
    .eq("thread_ts", root)
    .maybeSingle();

  let item: string;
  let first = false;
  if (known.data?.conversation.startsWith("inbox:")) {
    item = known.data.conversation.slice("inbox:".length);
    // Une demande close revient dans la liste : il y a du nouveau.
    await db
      .from("inbox")
      .update({ status: "accepted", updated_at: new Date().toISOString() })
      .eq("id", item);
  } else if (known.data) {
    // Un fil ouvert avant l'inbox, en onglet : il y reste.
    const conv = await db
      .from("conversations")
      .select("id")
      .eq("project_id", project.data.id)
      .eq("local_id", known.data.conversation)
      .maybeSingle();
    if (!conv.data) return;
    await db.from("requests").insert({
      user_id: L.user_id,
      project_id: project.data.id,
      conversation_id: conv.data.id,
      ...actorOf(L),
      kind: "message",
      payload: { text: signed, ...images },
    });
    return;
  } else {
    const made = await db
      .from("inbox")
      .insert({
        user_id: L.user_id,
        sender_id: await senderOf(L),
        machine_id: L.machine_id,
        local_id: L.local_id,
        sender: who ? `${who} · Slack` : "Slack",
        external_id: `slack:${e.channel}:${root}`,
        kind: "task",
        title: (text.split("\n")[0] || "Message Slack").slice(0, 120),
        body: text,
        status: "accepted",
      })
      .select("id")
      .single();
    if (made.error) throw new Error(`inbox: ${made.error.message}`);
    item = made.data.id;
    first = true;
    const ins = await db.from("slack_threads").insert({
      user_id: L.user_id,
      link_id: L.id,
      machine_id: L.machine_id,
      channel: e.channel,
      thread_ts: root,
      conversation: `inbox:${item}`,
    });
    if (ins.error) throw new Error(`thread: ${ins.error.message}`);
  }

  await db.from("requests").insert({
    user_id: L.user_id,
    project_id: project.data.id,
    ...actorOf(L),
    kind: "message",
    payload: { inbox: item, first, text: first ? `${BRIEF}\n\n---\n\n${signed}` : signed, ...images },
  });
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
