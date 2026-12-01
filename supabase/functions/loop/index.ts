// Le lien d'une boucle : l'appeler fait partir son tour tout de suite.
//
// Déployé sans vérification de JWT — l'appelant n'a pas de compte, il a le
// lien :
//
//   supabase functions deploy loop --no-verify-jwt
//
// Le jeton passe dans l'URL (`?t=…`) ou en `Authorization: Bearer …`.
//
//   GET ou POST  → 202 { status: "started" | "queued", message }
//                  409 { status: "refused", message }  — pas de boucle, poste fermé
//
// **Aucun texte n'entre par ici.** Le lien déclenche le message que l'humain a
// écrit dans la boucle ; ce que l'appelant enverrait en plus est ignoré.
// Voir `supabase/loop.sql`.

import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

/** Au-delà, le poste ne bat plus : better-vibes est fermé. Il bat chaque minute. */
const ALIVE_MS = 3 * 60_000;

/**
 * Les robots qui ouvrent un lien pour en montrer l'aperçu. Coller le lien dans
 * Slack ou un mail ne doit pas lancer un tour que personne n'a demandé.
 */
const PREVIEW =
  /slackbot|slack-imgproxy|discordbot|twitterbot|facebookexternalhit|linkedinbot|telegrambot|whatsapp|skypeuripreview|microsoftpreview|teams|googlebot|bingbot|applebot|embedly|iframely|outlook|mattermost|redditbot|pinterest|vkshare|w3c_validator/i;

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function tokenOf(req: Request, url: URL) {
  const auth = req.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return url.searchParams.get("t")?.trim() ?? "";
}

Deno.serve(async (req) => {
  // Une vérification de lien, pas un appel.
  if (req.method === "HEAD" || req.method === "OPTIONS") return new Response(null, { status: 204 });
  if (req.method !== "GET" && req.method !== "POST") return reply(405, { error: "GET or POST" });
  if (PREVIEW.test(req.headers.get("user-agent") ?? ""))
    return reply(200, { status: "ignored", message: "Aperçu de lien : rien n'a été lancé." });

  const url = new URL(req.url);
  const token = tokenOf(req, url);
  if (!token) return reply(401, { error: "missing token" });

  const hook = await db
    .from("loop_hooks")
    .select("id,machine_id,state,pending")
    .eq("token_hash", await sha256(token))
    .maybeSingle();
  if (hook.error) return reply(500, { error: "lookup failed" });
  if (!hook.data) return reply(401, { error: "unknown token" });
  const h = hook.data;

  const machine = await db.from("machines").select("last_seen").eq("id", h.machine_id).maybeSingle();
  if (machine.error) return reply(500, { error: "lookup failed" });
  const seen = machine.data ? Date.parse(machine.data.last_seen) : 0;
  if (Date.now() - seen > ALIVE_MS)
    return reply(409, { status: "refused", message: "better-vibes n'est pas ouvert sur ce poste." });
  if (h.state === "off")
    return reply(409, { status: "refused", message: "Aucune boucle ne tourne sur cette conversation." });

  const up = await db
    .from("loop_hooks")
    .update({ pending: true, fired_at: new Date().toISOString() })
    .eq("id", h.id);
  if (up.error) return reply(500, { error: "write failed" });

  return h.state === "busy" || h.pending
    ? reply(202, { status: "queued", message: "Un tour est en cours : le suivant part à sa fin." })
    : reply(202, { status: "started", message: "Lancé." });
});
