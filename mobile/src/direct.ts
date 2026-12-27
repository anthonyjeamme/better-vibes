import { supabase, type Machine, type RemoteProject } from "./supabase";

/**
 * **Le direct : parler au poste par sa porte, sans passer par la base.**
 *
 * Le poste ouvre un tunnel (`src-tauri/src/tunnel.rs`) et publie son adresse
 * sur sa ligne (`machines.tunnel_host`). Ce téléphone y envoie ses demandes,
 * signées par **sa** clé : une paire ECDSA P-256 tirée ici une fois, dont la
 * moitié privée ne peut pas sortir du navigateur (non exportable, gardée dans
 * IndexedDB), et dont la moitié publique est déposée sous le compte
 * (`device_keys`, `supabase/devices.sql`). Le poste vérifie seul la signature
 * et les droits (`src-tauri/src/gate.rs`, `docs/porte.md`).
 *
 * **Toujours un repli.** Pas d'adresse publiée, porte injoignable, clé pas
 * encore connue du poste (il relit la liste chaque minute) : on dépose la
 * demande dans la base, comme avant. `null` veut dire « passez par la base ».
 */

const DB = "better-vibes";
const STORE = "device";
const SLOT = "key";
/** Plus long que l'attente de la porte (20 s) : elle répond toujours avant. */
const TIMEOUT_MS = 25_000;

interface Stored {
  /** La ligne de `device_keys`. */
  id: string;
  /** Le compte pour qui elle a été déposée : un autre compte, une autre clé. */
  user: string;
  pair: CryptoKeyPair;
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function idbGet(): Promise<Stored | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(SLOT);
    r.onsuccess = () => resolve(r.result as Stored | undefined);
    r.onerror = () => reject(r.error);
  });
}

async function idbPut(v: Stored): Promise<void> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).put(v, SLOT);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function deviceName() {
  const ua = navigator.userAgent;
  const what = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : "Navigateur";
  return `${what} — ${new Date().toLocaleDateString("fr-FR")}`;
}

let pending: Promise<Stored | null> | null = null;

/**
 * La clé de cet appareil pour ce compte, tirée et déposée la première fois.
 * `null` si le navigateur ne sait pas (pas d'IndexedDB, pas de WebCrypto) ou
 * si la base refuse : le direct est alors simplement absent.
 */
export function deviceKey(): Promise<Stored | null> {
  pending ??= (async () => {
    try {
      const { data } = await supabase.auth.getSession();
      const user = data.session?.user.id;
      if (!user || !crypto?.subtle || !("indexedDB" in window)) return null;
      const known = await idbGet().catch(() => undefined);
      if (known && known.user === user) {
        // Toujours là, et pas révoquée ? Sinon on en tire une autre.
        const still = await supabase
          .from("device_keys")
          .select("id")
          .eq("id", known.id)
          .is("revoked_at", null)
          .maybeSingle();
        if (still.data) return known;
        if (still.error) return known;
      }
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
        "verify",
      ]);
      const pub = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
      const ins = await supabase
        .from("device_keys")
        .insert({ name: deviceName(), public_key: pub })
        .select("id")
        .single();
      if (ins.error || !ins.data) return null;
      const stored: Stored = { id: ins.data.id as string, user, pair };
      await idbPut(stored);
      return stored;
    } catch {
      return null;
    } finally {
      pending = null;
    }
  })();
  return pending;
}

/** Où est la porte de chaque projet : relu à chaque lecture des données. */
const routes = new Map<string, { machine: string; host: string }>();
/** Le projet de chaque conversation : une réponse ne nomme que sa question. */
const projectOfConversation = new Map<string, string>();

export function setRoutes(
  projects: RemoteProject[],
  machines: Machine[],
  conversations: { id: string; project_id: string }[]
) {
  routes.clear();
  for (const p of projects) {
    const m = machines.find((x) => x.id === p.machine_id);
    if (m?.tunnel_host) routes.set(p.id, { machine: m.id, host: m.tunnel_host });
  }
  projectOfConversation.clear();
  for (const c of conversations) projectOfConversation.set(c.id, c.project_id);
}

export const projectOf = (conversation: string) => projectOfConversation.get(conversation);

export interface DirectBody {
  kind: string;
  project_id: string;
  conversation_id?: string | null;
  payload: Record<string, unknown>;
}

/**
 * Envoie par la porte. Rend `null` quand il faut passer par la base, `""`
 * quand c'est fait, ou le message d'un refus du poste — pas de repli alors :
 * la base dirait la même chose, ou ferait deux fois le geste.
 */
export async function direct(body: DirectBody): Promise<string | null> {
  const r = await ask(body);
  return r && ("error" in r ? r.error : "");
}

/** Pareil, avec ce que le poste a rendu : pour une question, qui n'a pas de repli. */
export async function ask(body: DirectBody): Promise<{ result: unknown } | { error: string } | null> {
  const route = routes.get(body.project_id);
  if (!route) return null;
  const key = await deviceKey();
  if (!key) return null;
  const raw = JSON.stringify(body);
  const path = "/v1/requests";
  const time = String(Date.now());
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(18)).buffer);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const message = `bv1\n${route.machine}\nPOST\n${path}\n${time}\n${nonce}\n\n${hash}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.pair.privateKey,
    new TextEncoder().encode(message)
  );
  const started = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`https://${route.host}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bv-device": key.id,
        "x-bv-time": time,
        "x-bv-nonce": nonce,
        "x-bv-signature": b64url(sig),
      },
      body: raw,
      signal: ctl.signal,
    });
    // Admise, faite ou en cours.
    if (r.status === 200 || r.status === 202) {
      const out = (await r.json().catch(() => ({}))) as { result?: unknown };
      return { result: out.result ?? null };
    }
    // Clé pas encore connue du poste, poste sans porte, tunnel sans poste
    // derrière (502, 530…) : la base prend le relais.
    if (r.status === 401 || r.status === 404 || r.status >= 500) return null;
    const out = (await r.json().catch(() => ({}))) as { error?: unknown };
    return { error: typeof out.error === "string" ? out.error : `refusé par le poste (${r.status})` };
  } catch {
    // Une coupure tout de suite : rien n'est parti, la base prend le relais.
    // Au-delà, la demande a pu arriver : la redéposer la ferait deux fois.
    return Date.now() - started < 5_000 ? null : { error: "envoyé, sans confirmation du poste" };
  } finally {
    clearTimeout(timer);
  }
}
