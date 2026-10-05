// Le webhook de l'inbox : un outil extérieur y dépose une demande pour un
// projet, et vient relire où elle en est.
//
// Déployé sans vérification de JWT — l'appelant n'a pas de compte, il a un
// jeton d'expéditeur :
//
//   supabase functions deploy inbox --no-verify-jwt
//
// Le jeton passe dans l'URL (`?t=…`) ou en `Authorization: Bearer …`. Il est
// secret : on appelle depuis un serveur, jamais depuis une page.
//
//   POST { id, title, description?, kind?: "task" | "capture" }  → 201 { id, status }
//   GET  ?id=…                                                  → 200 { status, message }
//
// `title` est court : c'est la ligne de la liste de l'inbox. Le détail va dans
// `description`, qu'on lit en ouvrant la demande.
//
// Ce qui arrive ici ne fait rien tourner : ça attend dans l'inbox du projet
// qu'un humain l'accepte. Voir `supabase/inbox.sql`.

import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const ID_MAX = 200;
const TITLE_MAX = 120;
const BODY_MAX = 50_000;

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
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
  const url = new URL(req.url);
  const token = tokenOf(req, url);
  if (!token) return reply(401, { error: "missing token" });

  const sender = await db
    .from("inbox_senders")
    .select("id,user_id,machine_id,local_id,name")
    .eq("token_hash", await sha256(token))
    .maybeSingle();
  if (sender.error) return reply(500, { error: "lookup failed" });
  if (!sender.data) return reply(401, { error: "unknown token" });
  const s = sender.data;

  if (req.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    if (!id) return reply(400, { error: "id is required" });
    const r = await db
      .from("inbox")
      .select("status,message")
      .eq("sender_id", s.id)
      .eq("external_id", id)
      .maybeSingle();
    if (r.error) return reply(500, { error: "read failed" });
    if (!r.data) return reply(404, { error: "not found" });
    return reply(200, r.data);
  }

  if (req.method !== "POST") return reply(405, { error: "GET or POST" });

  let input: Record<string, unknown>;
  try {
    input = await req.json();
  } catch {
    return reply(400, { error: "body must be JSON" });
  }
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const body = typeof input.description === "string" ? input.description.trim() : "";
  const kind = input.kind === undefined ? "task" : input.kind;
  if (!id || id.length > ID_MAX) return reply(400, { error: `id is required, ${ID_MAX} chars max` });
  if (!title || title.length > TITLE_MAX)
    return reply(400, { error: `title is required, ${TITLE_MAX} chars max` });
  if (body.length > BODY_MAX) return reply(400, { error: `description is ${BODY_MAX} chars max` });
  if (kind !== "task" && kind !== "capture") return reply(400, { error: "kind is task or capture" });

  // Le projet doit être accessible de l'extérieur en ce moment : sa ligne dans
  // `projects` n'existe que tant que le réglage est allumé sur le poste.
  const project = await db
    .from("projects")
    .select("id")
    .eq("user_id", s.user_id)
    .eq("machine_id", s.machine_id)
    .eq("local_id", s.local_id)
    .maybeSingle();
  if (project.error) return reply(500, { error: "lookup failed" });
  if (!project.data) return reply(403, { error: "project is not reachable from outside" });

  // Renvoyer le même `id` ne refait rien : on rend la demande telle qu'elle est.
  const up = await db.from("inbox").upsert(
    {
      user_id: s.user_id,
      sender_id: s.id,
      machine_id: s.machine_id,
      local_id: s.local_id,
      sender: s.name,
      external_id: id,
      kind,
      title,
      body,
    },
    { onConflict: "sender_id,external_id", ignoreDuplicates: true },
  );
  if (up.error) return reply(500, { error: "write failed" });

  const now = await db
    .from("inbox")
    .select("status")
    .eq("sender_id", s.id)
    .eq("external_id", id)
    .single();
  if (now.error) return reply(500, { error: "read failed" });
  return reply(201, { id, status: now.data.status });
});
