/**
 * Le téléphone, de bout en bout : ce qu'il relit quand la base bouge.
 *
 * Avant : `supabase start`, `node scripts/e2e/apply-sql.mjs`, `playwright-core`
 * installé hors du dépôt (`PW=<chemin>`, comme les autres bancs). Puis
 * `node scripts/e2e/phone.e2e.mjs`.
 *
 * **Ce qu'on vérifie.** La vraie app mobile, servie par Vite contre le
 * Supabase local, dans un vrai navigateur, avec le vrai direct. On compte ses
 * requêtes : un battement de poste ne doit relire que les machines, une
 * conversation mise à jour ne rien relire du tout — et l'écran doit quand
 * même dire vrai, y compris quand un droit est donné puis retiré.
 */
import { execSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW || join(tmpdir(), "bv-pw", "node_modules", "playwright-core"));

const env = Object.fromEntries(
  execSync("supabase status -o env", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)="(.*)"$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]])
);
const URL = env.API_URL;
const ANON = env.ANON_KEY;
const PORT = 1439;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + d}`);
};
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
}

const admin = createClient(URL, env.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const run = Date.now().toString(36);
async function account(name, display) {
  const email = `${name}-${run}@e2e.test`;
  const password = `pw-${run}-${name}`;
  const made = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (made.error) throw new Error(made.error.message);
  const c = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const s = await c.auth.signInWithPassword({ email, password });
  if (s.error) throw new Error(s.error.message);
  await c.from("profiles").upsert({ id: s.data.user.id, email, name: display });
  return { c, id: s.data.user.id, email, password };
}
const must = (r) => {
  if (r.error) throw new Error(r.error.message);
  return r.data;
};

// ─── Le poste de Tony publie ─────────────────────────────────────────────────
const tony = await account("tony", "Tony");
const anne = await account("anne", "Anne");
const M = crypto.randomUUID();
must(await tony.c.from("machines").insert({ id: M, name: `mini-${run}` }));
const SITE = `Site-${run}`;
const P = must(await tony.c.from("projects").insert({ machine_id: M, local_id: "site", name: SITE }).select("id").single()).id;
const C1 = must(await tony.c.from("conversations").insert({ project_id: P, local_id: "c1", title: "Fil un" }).select("id").single()).id;
must(await tony.c.from("conversations").insert({ project_id: P, local_id: "c2", title: "Fil deux" }));
const ORG = must(await tony.c.rpc("create_org", { org_name: `Coq ${run}` }));
must(await tony.c.from("org_members").insert({ org_id: ORG, email: anne.email }));
await anne.c.rpc("claim_invites");

// ─── L'app mobile, la vraie ──────────────────────────────────────────────────
const vite = spawn("pnpm", ["exec", "vite", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], {
  cwd: "mobile",
  shell: true,
  stdio: "ignore",
  env: { ...process.env, VITE_SUPABASE_URL: URL, VITE_SUPABASE_KEY: ANON },
});
const stop = () => {
  try {
    execSync(`powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }"`, { stdio: "ignore" });
  } catch {}
  vite.kill();
};

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || "chrome", headless: true });
try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/`).catch(() => null))?.ok, 30_000);

  /** Un téléphone : sa page, et le compte de ses lectures par table. */
  async function phone(who) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
    const page = await ctx.newPage();
    const gets = {};
    page.on("request", (r) => {
      const m = r.url().match(/\/rest\/v1\/(rpc\/)?([a-z_]+)/);
      if (m && (r.method() === "GET" || m[1])) gets[m[2]] = (gets[m[2]] ?? 0) + 1;
    });
    await page.goto(`http://127.0.0.1:${PORT}/`);
    await page.locator("input[type=email]").fill(who.email);
    await page.locator("input[type=password]").fill(who.password);
    await page.locator("input[type=password]").press("Enter");
    const text = () => page.locator("body").innerText();
    return {
      page,
      text,
      sees: (s, ms) => until(async () => (await text()).includes(s), ms),
      lacks: (s, ms) => until(async () => !(await text()).includes(s), ms),
      gets,
      zero: () => Object.keys(gets).forEach((k) => delete gets[k]),
      total: () => Object.values(gets).reduce((a, b) => a + b, 0),
    };
  }

  const t = await phone(tony);
  check("connecté, Tony voit son projet", await t.sees(SITE, 15_000), (await t.text()).slice(0, 200));
  await t.page.getByText(SITE).first().click();
  check("et ses deux fils", (await t.sees("Fil un")) && (await t.sees("Fil deux")), (await t.text()).slice(0, 300));
  // Le direct met un instant à s'abonner ; on le laisse faire avant de compter.
  await sleep(4000);
  check("au repos, l'app ne relit rien", (t.zero(), await sleep(5000), t.total() === 0), JSON.stringify(t.gets));

  // ─── Un battement de poste ─────────────────────────────────────────────────
  t.zero();
  must(await tony.c.from("machines").update({ last_seen: new Date().toISOString() }).eq("id", M));
  await until(async () => t.gets.machines > 0, 6000);
  await sleep(3000);
  check("un battement ne relit que les machines", t.gets.machines === 1 && t.total() === 1, JSON.stringify(t.gets));

  // ─── Une conversation mise à jour : rien à relire ──────────────────────────
  t.zero();
  must(await tony.c.from("conversations").update({ title: "Fil renommé", state: "running", activity: [{ title: "Lecture du dépôt", done: false }] }).eq("id", C1));
  check("le titre changé arrive à l'écran", await t.sees("Fil renommé", 6000), (await t.text()).slice(0, 300));
  await sleep(3000);
  check("sans relire la liste des conversations", !t.gets.conversations, JSON.stringify(t.gets));

  // Le fil ouvert suit, lui aussi : son contenu se lit à part.
  await t.page.getByText("Fil renommé").first().click();
  await sleep(1500);
  t.zero();
  must(await tony.c.from("conversations").update({ transcript: [{ k: "user", t: "Bonjour" }, { k: "agent", t: `Réponse ${run}` }], last_reply: `Réponse ${run}`, state: "ready", activity: null, updated_at: new Date().toISOString() }).eq("id", C1));
  check("un message publié arrive dans le fil ouvert", await t.sees(`Réponse ${run}`, 6000), (await t.text()).slice(0, 300));
  await sleep(2500);
  check("en lisant ce seul fil, une fois", t.gets.conversations === 1 && t.total() === 1, JSON.stringify(t.gets));
  await t.page.goBack();
  await t.sees("Fil deux");

  // ─── Créer, supprimer ──────────────────────────────────────────────────────
  t.zero();
  const C3 = must(await tony.c.from("conversations").insert({ project_id: P, local_id: "c3", title: "Fil trois" }).select("id").single()).id;
  check("un fil créé apparaît", await t.sees("Fil trois", 6000));
  must(await tony.c.from("conversations").delete().eq("id", C3));
  check("un fil supprimé disparaît", await t.lacks("Fil trois", 6000));

  // ─── Une question de l'agent ───────────────────────────────────────────────
  const ask = await tony.c.from("asks").insert({ conversation_id: C1, question: `Question ${run} ?`, options: [{ id: "oui", name: "Oui" }] }).select("id").single();
  if (!ask.error) {
    check("une question posée est annoncée", await until(async () => t.gets.asks > 0, 6000), JSON.stringify(t.gets));
    must(await tony.c.from("asks").delete().eq("id", ask.data.id));
  } else console.log("  (asks : " + ask.error.message + ")");

  // ─── Une rafale : la boucle qui a rempli les journaux ──────────────────────
  await sleep(3000);
  t.zero();
  for (let i = 0; i < 40; i++) {
    await tony.c.from("machines").update({ last_seen: new Date().toISOString() }).eq("id", M);
    await tony.c.from("projects").update({ updated_at: new Date().toISOString() }).eq("id", P);
    await sleep(100);
  }
  await sleep(4000);
  check(`80 changements en rafale : ${t.total()} requêtes, pas plus de 12`, t.total() > 0 && t.total() <= 12, JSON.stringify(t.gets));
  check("et aucune sur les conversations", !t.gets.conversations, JSON.stringify(t.gets));

  // ─── Les droits : donnés, puis retirés ─────────────────────────────────────
  const a = await phone(anne);
  await sleep(5000);
  check("l'invitée ne voit pas le projet tant qu'il n'est pas ouvert", !(await a.text()).includes(SITE), (await a.text()).slice(0, 200));
  must(await tony.c.from("project_shares").insert({ project_id: P, org_id: ORG }));
  must(await tony.c.from("project_access").insert({ project_id: P, org_id: ORG, user_id: anne.id, level: 1 }));
  check("le droit donné, le projet apparaît chez elle", await a.sees(SITE, 10_000), (await a.text()).slice(0, 200));
  await a.page.getByText(SITE).first().click();
  check("avec ses fils", await a.sees("Fil deux", 6000), (await a.text()).slice(0, 300));
  a.zero();
  must(await tony.c.from("conversations").update({ title: "Fil deux bis" }).eq("project_id", P).eq("local_id", "c2"));
  check("elle suit les mises à jour, sans relire", (await a.sees("Fil deux bis", 6000)) && !a.gets.conversations, JSON.stringify(a.gets));
  must(await tony.c.from("project_access").delete().eq("project_id", P).eq("user_id", anne.id));
  check("le droit retiré, tout disparaît", (await a.lacks("Fil deux bis", 10_000)) && (await a.lacks(SITE, 10_000)), (await a.text()).slice(0, 200));
  a.zero();
  must(await tony.c.from("conversations").update({ title: "Secret" }).eq("project_id", P).eq("local_id", "c2"));
  await sleep(3000);
  check("et plus rien ne lui parvient", !(await a.text()).includes("Secret"));
  check("Tony, lui, voit toujours tout", await t.sees("Secret", 6000));
} finally {
  await browser.close().catch(() => {});
  stop();
  await admin.from("machines").delete().eq("id", M);
  for (const who of [tony, anne]) await admin.auth.admin.deleteUser(who.id);
}

console.log(bad ? `\n${bad} essai(s) en échec` : "\ntout passe");
process.exit(bad ? 1 : 0);
