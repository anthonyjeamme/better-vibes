// Le relais : déposer une demande **directement à la porte du poste**, au nom
// de la personne qui parle, plutôt que dans la table `requests`.
//
// Le poste publie l'adresse de sa porte (`machines.tunnel_host`) quand son
// tunnel est relié. On y envoie la demande signée par la clé du relais (secret
// `VOICE_RELAY_JWK`, sa moitié publique dans `relay_keys`), avec l'auteur
// nommé dans ce qui est signé (`x-bv-actor`). Le poste applique les droits de
// cet auteur, pas les nôtres : un relais n'en a aucun (`docs/porte.md`).
//
// **Jamais au détriment de l'accès actuel.** Pas de secret, pas d'adresse, une
// porte injoignable ou une clé que le poste ne connaît pas encore : `null`, et
// l'appelant dépose dans `requests` comme avant.

import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

const RAW = Deno.env.get("VOICE_RELAY_JWK") ?? "";
/** La clé du relais dans `relay_keys` : c'est l'appareil qu'il présente. */
const RELAY_ID = Deno.env.get("VOICE_RELAY_ID") ?? "";
/** Moins que la patience de l'app Claude (une trentaine de secondes), plus
 *  que celle de la porte (20 s) : elle répond toujours avant. */
const TIMEOUT_MS = 22_000;

let key: Promise<CryptoKey | null> | null = null;
function relayKey() {
  key ??= (async () => {
    if (!RAW || !RELAY_ID) return null;
    try {
      return await crypto.subtle.importKey(
        "jwk",
        JSON.parse(RAW),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"]
      );
    } catch {
      return null;
    }
  })();
  return key;
}

const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export type Relayed =
  | { ok: true; result: unknown; accepted: boolean }
  | { ok: false; error: string };

/**
 * Envoie par la porte du poste qui porte `machine`. `null` : passez par la
 * base. Sinon l'issue, telle que le poste la donne.
 */
export async function relay(
  user: SupabaseClient,
  actor: string,
  machine: string,
  body: { kind: string; project_id: string; conversation_id?: string | null; payload: Record<string, unknown> }
): Promise<Relayed | null> {
  const k = await relayKey();
  if (!k || !actor) return null;
  // Une base sans `tunnels.sql` : pas de colonne, pas de direct.
  const m = await user.from("machines").select("tunnel_host").eq("id", machine).maybeSingle();
  const host = (m.data as { tunnel_host?: string | null } | null)?.tunnel_host;
  if (m.error || !host) return null;

  const raw = JSON.stringify(body);
  const path = "/v1/requests";
  const time = String(Date.now());
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(18)).buffer);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const message = `bv1\n${machine}\nPOST\n${path}\n${time}\n${nonce}\n${actor}\n${hash}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, new TextEncoder().encode(message));

  const started = Date.now();
  try {
    const r = await fetch(`https://${host}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bv-device": RELAY_ID,
        "x-bv-actor": actor,
        "x-bv-time": time,
        "x-bv-nonce": nonce,
        "x-bv-signature": b64url(sig),
      },
      body: raw,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const out = (await r.json().catch(() => ({}))) as { result?: unknown; error?: unknown };
    if (r.status === 200) return { ok: true, result: out.result ?? null, accepted: false };
    if (r.status === 202) return { ok: true, result: null, accepted: true };
    // Le poste ne nous connaît pas encore, n'a pas de porte, ou le tunnel n'a
    // personne derrière : la base prend le relais.
    if (r.status === 401 || r.status === 404 || r.status >= 500) return null;
    return { ok: false, error: typeof out.error === "string" ? out.error : `refusé (${r.status})` };
  } catch {
    // Coupé tout de suite : rien n'est parti. Au-delà, la demande a pu
    // arriver : la redéposer la ferait deux fois.
    if (Date.now() - started < 5_000) return null;
    return { ok: true, result: null, accepted: true };
  }
}
