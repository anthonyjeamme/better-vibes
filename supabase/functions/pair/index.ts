// L'appairage d'une machine d'organisation : un code contre une identité.
//
// Un admin tire un code sur le site (`create_pairing`, `supabase/access.sql`).
// On le tape une fois sur la machine ; elle le présente ici, et repart avec un
// compte à elle — pas celui d'une personne. C'est avec lui qu'elle publie ses
// projets et lit ses demandes, par les mêmes règles que n'importe quel poste.
//
// Personne n'est connecté à ce moment-là : c'est le code qui autorise. Il sert
// une fois et vit un quart d'heure.
//
// Révoquer la machine (`revoke_machine`) lui retire tout, tout de suite, même
// si son jeton court encore.
//
//   supabase functions deploy pair --no-verify-jwt

import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });

function secret() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json(405, { error: "POST" });

  let body: { code?: unknown; name?: unknown };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "JSON invalide" });
  }
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!code) return json(400, { error: "code manquant" });

  // Avant de créer quoi que ce soit : un mauvais code ne doit rien laisser.
  const ok = await db.rpc("pairing_valid", { code });
  if (ok.error) return json(500, { error: ok.error.message });
  if (!ok.data) return json(403, { error: "Code inconnu, déjà utilisé ou expiré." });

  const email = `machine-${crypto.randomUUID()}@machines.better-vibes.invalid`;
  const password = secret();
  const made = await db.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { machine: true, name },
  });
  if (made.error || !made.data.user) {
    return json(500, { error: made.error?.message ?? "compte non créé" });
  }

  const redeemed = await db.rpc("redeem_pairing", { code, account: made.data.user.id, machine_name: name });
  if (redeemed.error) {
    // Le code est parti entre-temps : le compte ne sert à rien.
    await db.auth.admin.deleteUser(made.data.user.id);
    return json(403, { error: "Code inconnu, déjà utilisé ou expiré." });
  }

  const org = await db.from("orgs").select("name").eq("id", redeemed.data).maybeSingle();
  return json(200, { email, password, org_id: redeemed.data, org_name: org.data?.name ?? "" });
});
