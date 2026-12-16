/**
 * La porte du poste, de l'extérieur — signée comme le fera le téléphone.
 *
 * Deux temps, parce que la porte lit sa liste de clés au démarrage :
 *
 *   node scripts/e2e/gate.e2e.mjs --prepare "%APPDATA%/dev.bettervibes.trial"
 *     tire deux appareils (WebCrypto, P-256, comme un navigateur), écrit leur
 *     liste dans `gate-trust.json` du dossier de réglages donné, et garde les
 *     clés privées à côté (`gate-e2e-keys.json`) pour l'étape suivante ;
 *   (lancer l'application d'essai : `pnpm trial`)
 *   node scripts/e2e/gate.e2e.mjs --port 51234 "%APPDATA%/dev.bettervibes.trial"
 *     joue les cas contre la porte qui écoute sur ce port.
 *
 * Ce qu'on vérifie : la signature d'un navigateur passe la vérification de
 * Rust (le format de la clé, de la signature, du message signé) ; tout le
 * reste est refusé — sans signature, signature fausse, rejouée, hors délai,
 * projet sans droit, geste sans route. L'essai n'a pas de pont : une demande
 * admise reste sans issue, et la porte répond « acceptée » (202) au bout de
 * son délai. C'est le signe qu'elle a passé toutes les vérifications.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes, webcrypto } from "node:crypto";

const { subtle } = webcrypto;
const args = process.argv.slice(2);
const flag = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const MACHINE = "e2e-machine";
const b64 = (buf) => Buffer.from(buf).toString("base64url");

async function device() {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    id: crypto.randomUUID(),
    pub: b64(await subtle.exportKey("raw", pair.publicKey)),
    priv: await subtle.exportKey("jwk", pair.privateKey),
  };
}

if (flag("--prepare")) {
  const dir = flag("--prepare");
  const anne = await device();
  const tony = await device();
  const trust = {
    machine: MACHINE,
    account: "tony",
    at: Date.now(),
    rights: [
      { user: "tony", name: "tony", project: "site", level: 4, commands: true },
      { user: "anne", name: "anne", project: "site", level: 2, commands: false },
    ],
    keys: [
      { device: tony.id, user: "tony", key: tony.pub },
      { device: anne.id, user: "anne", key: anne.pub },
    ],
  };
  writeFileSync(join(dir, "gate-trust.json"), JSON.stringify(trust));
  writeFileSync(join(dir, "gate-e2e-keys.json"), JSON.stringify({ anne, tony }));
  console.log("liste écrite ; lancer l'essai, puis --port");
  process.exit(0);
}

const port = flag("--port");
const dir = args[args.length - 1];
const keys = JSON.parse(readFileSync(join(dir, "gate-e2e-keys.json"), "utf8"));
// `--base https://….trycloudflare.com` : la même porte, à travers le tunnel.
const base = flag("--base") ?? `http://127.0.0.1:${port}`;

async function signed(who, body, { time = Date.now(), nonce = b64(randomBytes(16)), path = "/v1/requests", machine = MACHINE } = {}) {
  const d = keys[who];
  const key = await subtle.importKey("jwk", d.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const raw = Buffer.from(JSON.stringify(body));
  const hash = createHash("sha256").update(raw).digest("hex");
  const msg = `bv1\n${machine}\nPOST\n${path}\n${time}\n${nonce}\n\n${hash}`; // ligne vide : pas d'auteur nommé
  const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(msg));
  return {
    raw,
    headers: {
      "content-type": "application/json",
      "x-bv-device": d.id,
      "x-bv-time": String(time),
      "x-bv-nonce": nonce,
      "x-bv-signature": b64(sig),
    },
  };
}
const post = (s, path = "/v1/requests") =>
  fetch(base + path, { method: "POST", headers: s.headers, body: s.raw }).then(async (r) => ({
    status: r.status,
    body: await r.json().catch(() => null),
  }));

let bad = 0;
function check(name, ok, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — ${detail}`}`);
}

const msg = { kind: "message", project_id: "site", conversation_id: "c1", payload: { text: "bonjour" } };

const ping = await fetch(`${base}/v1/ping`).then((r) => r.json());
check("ping répond, sans rien dire du poste", JSON.stringify(ping) === '{"ok":true}', JSON.stringify(ping));
check("une autre route n'existe pas", (await fetch(`${base}/invoke/list_projects`)).status === 404);

const unsigned = await fetch(`${base}/v1/requests`, { method: "POST", body: JSON.stringify(msg) });
check("sans signature : 401", unsigned.status === 401, String(unsigned.status));

const forged = await signed("anne", msg);
forged.headers["x-bv-signature"] = b64(randomBytes(64));
check("signature fausse : 401", (await post(forged)).status === 401);

const other = await signed("anne", msg, { machine: "autre" });
check("signée pour une autre machine : 401", (await post(other)).status === 401);

const old = await signed("anne", msg, { time: Date.now() - 5 * 60_000 });
check("trop vieille : 401", (await post(old)).status === 401);

const cmd = await signed("anne", { kind: "command", project_id: "site", payload: {} });
const c = await post(cmd);
check("commande sans le droit : 403", c.status === 403, JSON.stringify(c));

const v3 = await signed("anne", { ...msg, project_id: "v3" });
const p = await post(v3);
check("projet sans accès : 403", p.status === 403, JSON.stringify(p));

const weird = await signed("tony", { kind: "invoke", project_id: "site", payload: {} });
check("geste sans route : 400", (await post(weird)).status === 400);

const good = await signed("anne", msg);
const t0 = Date.now();
const g = await post(good);
check(
  "signée par un navigateur, avec le droit : admise",
  g.status === 202 || g.status === 200 || g.status === 422,
  JSON.stringify(g)
);
console.log(`     (issue ${g.status} en ${Math.round((Date.now() - t0) / 1000)} s)`);
check("la même, rejouée : 401", (await post(good)).status === 401);

process.exit(bad ? 1 : 0);
