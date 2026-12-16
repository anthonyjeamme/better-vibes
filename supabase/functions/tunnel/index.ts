// Le tunnel d'un poste : créé à sa première demande, rendu ensuite.
//
// Un poste connecté (son compte, ou le compte technique d'une machine
// d'organisation) demande ici le tunnel de sa machine. La première fois, on le
// crée chez Cloudflare — un tunnel « géré localement » : c'est cloudflared, sur
// le poste, qui dit où envoyer (`--url`, la porte) — et l'adresse
// `tunnel-<id>.bettervibes.app` qui y mène. Ensuite on rend le même.
//
// Ce que le poste reçoit : le jeton de lancement de son tunnel, et l'adresse.
// Le jeton permet de servir cette adresse, rien d'autre : il ne donne aucun
// accès au compte Cloudflare, et la porte refuse toujours ce qui n'est pas
// signé par une clé connue.
//
//   POST { machine }                 → { token, host }
//   POST { machine, action: "delete" } → le tunnel et son adresse disparaissent
//
// Le jeton Cloudflare de better-vibes ne quitte pas cette fonction. Il lui
// faut : Account › Cloudflare Tunnel › Edit, et Zone › DNS › Edit sur
// bettervibes.app. Secrets :
//
//   supabase secrets set CF_API_TOKEN=… CF_ACCOUNT_ID=… CF_ZONE_ID=…
//   supabase functions deploy tunnel --no-verify-jwt
//
// Sans ces secrets, on répond 503 : le poste reste joignable par la base,
// comme avant.

import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const CF_TOKEN = Deno.env.get("CF_API_TOKEN") ?? "";
const CF_ACCOUNT = Deno.env.get("CF_ACCOUNT_ID") ?? "";
const CF_ZONE = Deno.env.get("CF_ZONE_ID") ?? "";
const DOMAIN = Deno.env.get("TUNNEL_DOMAIN") ?? "bettervibes.app";

// Le poste appelle depuis sa fenêtre de service, une page web : le navigateur
// demande d'abord la permission (OPTIONS). Sans réponse, rien ne part.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });

async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${CF_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await r.json().catch(() => ({}))) as {
    success?: boolean;
    result?: T;
    errors?: { message: string }[];
  };
  if (!r.ok || !out.success) {
    throw new Error(`Cloudflare ${method} ${path} : ${out.errors?.map((e) => e.message).join(", ") || r.status}`);
  }
  return out.result as T;
}

/** Dix caractères au hasard, sans rien de lisible. */
function slug() {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  const b = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(b, (x) => a[x % a.length]).join("");
}

function secret() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b));
}

const hostOf = (s: string) => `tunnel-${s}.${DOMAIN}`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json(405, { error: "POST" });
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const who = await admin.auth.getUser(jwt);
  const user = who.data.user;
  if (who.error || !user) return json(401, { error: "non connecté" });

  let body: { machine?: unknown; action?: unknown };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "JSON invalide" });
  }
  const machine = typeof body.machine === "string" ? body.machine : "";
  if (!machine) return json(400, { error: "machine manquante" });

  // La machine est-elle à ce compte, et ce compte est-il encore en vie ?
  const mine = await admin.from("machines").select("id").eq("id", machine).eq("user_id", user.id).maybeSingle();
  if (mine.error) return json(500, { error: mine.error.message });
  if (!mine.data) return json(403, { error: "machine inconnue pour ce compte" });
  const revoked = await admin
    .from("machine_accounts")
    .select("revoked_at")
    .eq("user_id", user.id)
    .maybeSingle();
  if (revoked.data?.revoked_at) return json(403, { error: "machine révoquée" });

  if (!CF_TOKEN || !CF_ACCOUNT || !CF_ZONE) return json(503, { error: "tunnel non configuré" });

  const known = await admin.from("machine_tunnels").select("*").eq("machine_id", machine).maybeSingle();
  if (known.error) return json(500, { error: known.error.message });

  try {
    if (body.action === "delete") {
      if (known.data) {
        if (known.data.dns_id) {
          await cf("DELETE", `/zones/${CF_ZONE}/dns_records/${known.data.dns_id}`).catch(() => {});
        }
        await cf("DELETE", `/accounts/${CF_ACCOUNT}/cfd_tunnel/${known.data.tunnel_id}/connections`).catch(() => {});
        await cf("DELETE", `/accounts/${CF_ACCOUNT}/cfd_tunnel/${known.data.tunnel_id}`);
        await admin.from("machine_tunnels").delete().eq("machine_id", machine);
      }
      await admin.from("machines").update({ tunnel_host: null }).eq("id", machine);
      return json(200, { ok: true });
    }

    let row = known.data as { slug: string; tunnel_id: string } | null;
    if (!row) {
      const s = slug();
      const t = await cf<{ id: string }>("POST", `/accounts/${CF_ACCOUNT}/cfd_tunnel`, {
        name: `bv-${s}`,
        config_src: "local",
        tunnel_secret: secret(),
      });
      const dns = await cf<{ id: string }>("POST", `/zones/${CF_ZONE}/dns_records`, {
        type: "CNAME",
        name: hostOf(s),
        content: `${t.id}.cfargotunnel.com`,
        proxied: true,
        comment: "better-vibes : tunnel d'un poste",
      });
      const ins = await admin.from("machine_tunnels").insert({
        machine_id: machine,
        user_id: user.id,
        slug: s,
        tunnel_id: t.id,
        dns_id: dns.id,
      });
      if (ins.error) {
        // Une autre demande l'a créé en même temps : on défait le nôtre.
        await cf("DELETE", `/zones/${CF_ZONE}/dns_records/${dns.id}`).catch(() => {});
        await cf("DELETE", `/accounts/${CF_ACCOUNT}/cfd_tunnel/${t.id}`).catch(() => {});
        const again = await admin.from("machine_tunnels").select("*").eq("machine_id", machine).single();
        if (again.error) return json(500, { error: again.error.message });
        row = again.data;
      } else {
        row = { slug: s, tunnel_id: t.id };
      }
    }
    const token = await cf<string>("GET", `/accounts/${CF_ACCOUNT}/cfd_tunnel/${row!.tunnel_id}/token`);
    return json(200, { token, host: hostOf(row!.slug) });
  } catch (e) {
    return json(502, { error: String(e) });
  }
});
