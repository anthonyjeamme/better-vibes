/**
 * Les droits, de bout en bout, contre un vrai Supabase local.
 *
 * `supabase start`, `node scripts/e2e/apply-sql.mjs`, puis
 * `node scripts/e2e/access.e2e.mjs`
 *
 * `scripts/try-access.ts` vérifie les règles dans un Postgres embarqué, avec un
 * faux `auth`. Ici, rien n'est faux : de vrais comptes, de vrais jetons, et les
 * quatre portes par lesquelles on entre — l'API (ce que fait l'app mobile), le
 * direct (ce qu'écoute le poste), le seau des images, et le connecteur vocal.
 * Plus l'appairage d'une machine d'organisation, par sa fonction.
 *
 * Le « poste » est joué par le compte de Tony : il publie ses projets, écoute
 * les demandes et les efface une fois « traitées », comme `bridge.ts`.
 */
import { execSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";

const env = Object.fromEntries(
  execSync("supabase status -o env", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)="(.*)"$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]])
);
const URL = env.API_URL;
const ANON = env.ANON_KEY;
const SERVICE = env.SERVICE_ROLE_KEY;
if (!URL || !ANON || !SERVICE) {
  console.log("Supabase local introuvable : `supabase start` d'abord.");
  process.exit(1);
}

let bad = 0;
function check(name, ok, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
}

const admin = createClient(URL, SERVICE, { auth: { persistSession: false } });
const run = Date.now().toString(36);

/** Un vrai compte, connecté par mot de passe. */
async function account(name, display = "") {
  const email = `${name}-${run}@e2e.test`;
  const password = `pw-${run}-${name}`;
  const made = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (made.error) throw new Error(made.error.message);
  const c = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const s = await c.auth.signInWithPassword({ email, password });
  if (s.error) throw new Error(s.error.message);
  await c.from("profiles").upsert({ id: s.data.user.id, email, name: display });
  return { c, id: s.data.user.id, email, token: s.data.session.access_token };
}

const names = async (who, table) =>
  ((await who.c.from(table).select("name").order("name")).data ?? []).map((r) => r.name).join(",");

const tony = await account("tony", "Tony");
const anne = await account("anne", "Anne-Catherine");
const carl = await account("carl");
const zed = await account("zed");

// ─── Le poste de Tony publie ─────────────────────────────────────────────────

const M = crypto.randomUUID();
{
  const r = await tony.c.from("machines").insert({ id: M, name: "mini" });
  if (r.error) throw new Error(r.error.message);
}
const P = {};
const C = {};
for (const name of ["V3", "Site", "Maison"]) {
  const p = await tony.c
    .from("projects")
    .insert({
      machine_id: M,
      local_id: name,
      name,
      commands: name === "Maison" ? [{ id: "volet", name: "Volet", params: [] }] : null,
    })
    .select("id")
    .single();
  if (p.error) throw new Error(p.error.message);
  P[name] = p.data.id;
  const c = await tony.c
    .from("conversations")
    .insert({ project_id: p.data.id, local_id: "c1", title: `fil ${name}` })
    .select("id")
    .single();
  if (c.error) throw new Error(c.error.message);
  C[name] = c.data.id;
}

const org = await tony.c.rpc("create_org", { org_name: `Coq ${run}` });
const ORG = org.data;
for (const who of [anne, carl]) {
  await tony.c.from("org_members").insert({ org_id: ORG, email: who.email });
  await who.c.rpc("claim_invites");
}
await tony.c.rpc("set_member_role", { o: ORG, member_email: carl.email, new_role: "admin" });

// ─── L'API : ce que fait l'app mobile ────────────────────────────────────────

check("rien n'est ouvert par défaut", (await names(anne, "projects")) === "" && (await names(carl, "projects")) === "");

await tony.c.from("project_shares").insert({ project_id: P.Site, org_id: ORG });
await tony.c.from("project_shares").insert({ project_id: P.Maison, org_id: ORG });
{
  const r = await carl.c
    .from("project_access")
    .insert({ project_id: P.Site, org_id: ORG, user_id: anne.id, level: 2 });
  check("l'admin donne « écrire » sur Site", !r.error, r.error?.message);
}
check("Anne voit Site, et lui seul", (await names(anne, "projects")) === "Site", await names(anne, "projects"));
check("Anne voit la machine", (await names(anne, "machines")) === "mini");
check("l'admin voit ce qui est ouvert", (await names(carl, "projects")) === "Maison,Site");
check("un inconnu ne voit rien", (await names(zed, "projects")) === "" && (await names(zed, "machines")) === "");
{
  const r = await anne.c.rpc("my_rights");
  const mine = (r.data ?? []).find((x) => x.project_id === P.Site);
  check("ses droits, d'un appel", r.data?.length === 1 && mine?.level === 2 && mine?.commands === false && mine?.manage === false);
  const t = await tony.c.rpc("my_rights");
  check("ceux de Tony", t.data?.length === 3 && t.data.every((x) => x.level === 4 && x.commands && x.manage));
}

// ─── Le direct : le poste écoute, l'invitée aussi ────────────────────────────

const seenByPc = [];
const seenByAnne = [];
const pcChannel = tony.c
  .channel("pc")
  .on("postgres_changes", { event: "INSERT", schema: "public", table: "requests" }, (e) => seenByPc.push(e.new));
const anneChannel = anne.c
  .channel("anne")
  .on("postgres_changes", { event: "UPDATE", schema: "public", table: "conversations" }, (e) =>
    seenByAnne.push(e.new)
  );
await tony.c.realtime.setAuth(tony.token);
await anne.c.realtime.setAuth(anne.token);
await new Promise((ok) => pcChannel.subscribe((s) => s === "SUBSCRIBED" && ok()));
await new Promise((ok) => anneChannel.subscribe((s) => s === "SUBSCRIBED" && ok()));
// « SUBSCRIBED » précède de peu l'écoute réelle des changements de la base.
await sleep(2000);

const sent = await anne.c
  .from("requests")
  .insert({ project_id: P.Site, conversation_id: C.Site, kind: "message", payload: { text: "bonjour" } })
  .select("*")
  .single();
check("Anne écrit dans Site", !sent.error, sent.error?.message);
check(
  "signée par la base",
  sent.data?.user_id === tony.id && sent.data?.actor === anne.id && sent.data?.actor_name === "Anne-Catherine" &&
    sent.data?.rights?.level === 2
);
check(
  "le poste la reçoit en direct, avec son auteur",
  await until(() => seenByPc.some((r) => r.id === sent.data?.id && r.actor === anne.id && r.actor_name === "Anne-Catherine"))
);
{
  const r = await anne.c.from("requests").insert({ project_id: P.V3, kind: "message", payload: {} });
  check("pas dans la V3", !!r.error);
  const x = await anne.c
    .from("requests")
    .insert({ project_id: P.Site, conversation_id: C.V3, kind: "message", payload: {} });
  check("ni dans une conversation de la V3 en passant par Site", !!x.error);
  const k = await anne.c.from("requests").insert({ project_id: P.Site, kind: "command", payload: {} });
  check("pas de commande", !!k.error);
}

await tony.c.from("conversations").update({ last_reply: "secret V3" }).eq("id", C.V3);
await tony.c.from("conversations").update({ last_reply: "réponse Site" }).eq("id", C.Site);
check("Anne suit Site en direct", await until(() => seenByAnne.some((r) => r.id === C.Site)));
await sleep(600);
check("jamais la V3", !seenByAnne.some((r) => r.id === C.V3));

// ─── Décider ─────────────────────────────────────────────────────────────────

const ask = await tony.c
  .from("asks")
  .insert({ conversation_id: C.Site, question: "Valider ?", options: [{ id: "0", label: "Oui", kind: "ask" }] })
  .select("id")
  .single();
{
  const r = await anne.c.from("asks").update({ answer: "x" }).eq("id", ask.data.id).select("id");
  check("« écrire » ne répond pas", (r.data ?? []).length === 0);
}

// ─── Le seau des images ──────────────────────────────────────────────────────

const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
const path = `${anne.id}/to/${P.Site}/${crypto.randomUUID()}.png`;
const elsewhere = `${anne.id}/to/${crypto.randomUUID()}/x.png`;
{
  const up = await anne.c.storage.from("attachments").upload(path, png);
  check("Anne dépose une image", !up.error, up.error?.message);
  const no = await anne.c.storage.from("attachments").upload(`${tony.id}/x.png`, png);
  check("pas dans le dossier de Tony", !!no.error);
  const z = await zed.c.storage.from("attachments").download(path);
  check("un inconnu ne la lit pas", !!z.error);
  const d = await tony.c.storage.from("attachments").download(path);
  check("le poste la rapatrie", !d.error && d.data?.size === 4, d.error?.message);
  await anne.c.storage.from("attachments").upload(elsewhere, png);
  const other = await tony.c.storage.from("attachments").download(elsewhere);
  check("mais pas ce qu'elle envoie ailleurs", !!other.error);
  const rm = await tony.c.storage.from("attachments").remove([path]);
  check("et l'efface", !rm.error && (rm.data ?? []).length === 1, rm.error?.message);
}

// Les captures que le poste envoie : lisibles par qui lit la conversation.
{
  const site = `${tony.id}/out/${C.Site}/a.jpg`;
  const v3 = `${tony.id}/out/${C.V3}/a.jpg`;
  for (const p of [site, v3]) await tony.c.storage.from("attachments").upload(p, png, { contentType: "image/jpeg" });
  const ok = await anne.c.storage.from("attachments").createSignedUrls([site, v3], 60);
  const by = Object.fromEntries((ok.data ?? []).map((d) => [d.path, d.signedUrl]));
  check("Anne voit les captures de Site", !!by[site], JSON.stringify(ok));
  check("pas celles de la V3", !by[v3]);
  const l = await anne.c.storage.from("attachments").list(`${tony.id}/out/${C.V3}`);
  check("et ne peut pas les lister", (l.data ?? []).length === 0);
  const z = await zed.c.storage.from("attachments").createSignedUrls([site], 60);
  check("un inconnu, aucune", !(z.data ?? []).some((d) => d.signedUrl));
  const rm = await anne.c.storage.from("attachments").remove([site]);
  check("Anne ne les efface pas", (rm.data ?? []).length === 0);
}

// ─── Le connecteur vocal ─────────────────────────────────────────────────────

let rpcId = 0;
async function voice(who, name, args = {}) {
  const r = await fetch(`${URL}/functions/v1/voice`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${who.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json();
  return { text: j.result?.content?.[0]?.text ?? JSON.stringify(j), isError: !!j.result?.isError };
}
{
  const r = await fetch(`${URL}/functions/v1/voice`, { method: "POST", body: "{}" });
  check("vocal : sans jeton, 401", r.status === 401);
}

// Le poste « traite » : il efface ce qu'il reçoit, comme `bridge.ts`.
const pcWork = tony.c
  .channel("pc-work")
  .on("postgres_changes", { event: "INSERT", schema: "public", table: "requests" }, async (e) => {
    if (e.new.kind === "command") {
      await tony.c
        .from("requests")
        .update({ status: "done", result: { code: 0, stdout: `fait pour ${e.new.actor_name}`, stderr: "", timedOut: false, ms: 10 } })
        .eq("id", e.new.id);
    } else await tony.c.from("requests").delete().eq("id", e.new.id);
  });
await new Promise((ok) => pcWork.subscribe((s) => s === "SUBSCRIBED" && ok()));

{
  const list = await voice(anne, "voir_conversations");
  check("vocal : Anne entend Site", list.text.includes("« Site »") && list.text.includes("fil Site"), list.text);
  check("vocal : pas la V3, ni Maison", !list.text.includes("V3") && !list.text.includes("Maison"));
  const mine = await voice(tony, "voir_conversations");
  check("vocal : Tony entend tout", ["V3", "Site", "Maison"].every((n) => mine.text.includes(`« ${n} »`)));

  const read = await voice(anne, "lire_conversation", { conversation_id: C.V3 });
  check("vocal : Anne ne lit pas une conversation de la V3", read.isError, read.text);

  const ok = await voice(anne, "envoyer", { conversation_id: C.Site, texte: "fais le point" });
  check("vocal : Anne envoie dans Site", !ok.isError && ok.text.startsWith("Transmis"), ok.text);
  check(
    "vocal : la demande est signée Anne",
    seenByPc.some((r) => r.payload?.text === "fais le point" && r.actor === anne.id && r.payload?.source === "voice")
  );
  const no = await voice(anne, "envoyer", { conversation_id: C.V3, texte: "coucou" });
  check("vocal : pas dans la V3", no.isError, no.text);
  const fresh = await voice(anne, "envoyer", { projet_id: P.V3, texte: "coucou", titre: "essai" });
  check("vocal : ni une nouvelle conversation dans la V3", fresh.isError, fresh.text);

  const answer = await voice(anne, "repondre", { conversation_id: C.Site, option: 1 });
  check("vocal : Anne ne répond pas sans « décider »", answer.isError && answer.text.includes("pas y répondre"), answer.text);

  const note = await voice(anne, "noter", { projet_id: P.Site, texte: "penser au logo" });
  check("vocal : Anne note dans Site", !note.isError, note.text);

  // Maison : Anne reçoit « lire » seulement.
  await carl.c.from("project_access").insert({ project_id: P.Maison, org_id: ORG, user_id: anne.id, level: 1 });
  const ro = await voice(anne, "envoyer", { projet_id: P.Maison, texte: "coucou", titre: "essai" });
  check("vocal : « lire » ne suffit pas pour écrire, et c'est dit", ro.isError && ro.text.includes("pas le droit"), ro.text);

  const cmds = await voice(anne, "voir_commandes");
  check("vocal : les commandes ne s'annoncent pas à Anne", !cmds.text.includes("Volet"), cmds.text);
  const run1 = await voice(anne, "lancer_commande", { projet_id: P.Maison, commande: "volet" });
  check("vocal : Anne ne lance pas le volet", run1.isError && run1.text.includes("pas le droit"), run1.text);

  // Tony permet les commandes sur Maison, l'admin les donne à Anne.
  await tony.c.from("project_shares").update({ allow_commands: true, max_level: 3 }).eq("project_id", P.Maison).eq("org_id", ORG);
  await carl.c.from("project_access").update({ commands: true }).eq("project_id", P.Maison).eq("user_id", anne.id);
  const cmds2 = await voice(anne, "voir_commandes");
  check("vocal : une fois permises, elles s'annoncent", cmds2.text.includes("Volet"), cmds2.text);
  const run2 = await voice(anne, "lancer_commande", { projet_id: P.Maison, commande: "volet" });
  check("vocal : et se lancent, au nom d'Anne", !run2.isError && run2.text.includes("fait pour Anne-Catherine"), run2.text);

  // « Décider » sur Site.
  await tony.c.from("project_shares").update({ max_level: 3 }).eq("project_id", P.Site).eq("org_id", ORG);
  await carl.c.from("project_access").update({ level: 3 }).eq("project_id", P.Site).eq("user_id", anne.id);
  const yes = await voice(anne, "repondre", { conversation_id: C.Site, option: 1 });
  const row = await tony.c.from("asks").select("answer,answered_by,answered_name").eq("id", ask.data.id).single();
  check(
    "vocal : avec « décider », la réponse part, signée",
    row.data?.answer !== null && row.data?.answered_by === anne.id && row.data?.answered_name === "Anne-Catherine",
    `${yes.text} / ${JSON.stringify(row.data)}`
  );
}

// ─── Une machine d'organisation ──────────────────────────────────────────────

async function pair(code, name = "srv") {
  const r = await fetch(`${URL}/functions/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  return { status: r.status, body: await r.json() };
}
{
  const bad1 = await pair("AAAAA-AAAAA");
  check("appairage : un mauvais code est refusé", bad1.status === 403);
  const no = await anne.c.rpc("create_pairing", { o: ORG });
  check("appairage : un membre ne tire pas de code", !!no.error);
  const code = await carl.c.rpc("create_pairing", { o: ORG });
  const got = await pair(code.data);
  check("appairage : le code donne une identité", got.status === 200 && !!got.body.password && got.body.org_id === ORG, JSON.stringify(got.body));
  const again = await pair(code.data);
  check("appairage : une seule fois", again.status === 403);

  const srv = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const s = await srv.auth.signInWithPassword({ email: got.body.email, password: got.body.password });
  check("la machine se connecte avec", !s.error, s.error?.message);
  const M2 = crypto.randomUUID();
  const m = await srv.from("machines").insert({ id: M2, name: "srv" }).select("org_id").single();
  check("elle appartient à l'organisation", m.data?.org_id === ORG, m.error?.message);
  await srv.from("projects").insert({ machine_id: M2, local_id: "intra", name: "Intranet" });
  check("les admins voient ses projets", (await names(carl, "projects")).includes("Intranet"));
  check("pas les membres", !(await names(anne, "projects")).includes("Intranet"));
  check("elle ne voit pas les projets des autres", (await names({ c: srv }, "projects")) === "Intranet");
  const list = await carl.c.from("machine_accounts").select("user_id,name,revoked_at").eq("org_id", ORG);
  check("l'admin la retrouve dans la liste", list.data?.length === 1 && list.data[0].name === "srv");
  const rv = await carl.c.rpc("revoke_machine", { account: s.data.user.id });
  check("l'admin la révoque", !rv.error, rv.error?.message);
  check("révoquée : plus rien, même avec son jeton", (await names({ c: srv }, "projects")) === "" && !!(await srv.from("machines").insert({ id: M2, name: "srv" })).error);
  check("et ses projets ont disparu", !(await names(carl, "projects")).includes("Intranet"));
}

// ─── Partir ──────────────────────────────────────────────────────────────────

await tony.c.from("org_members").delete().eq("org_id", ORG).eq("email", anne.email);
check("retirée : plus rien par l'API", (await names(anne, "projects")) === "");
{
  const list = await voice(anne, "voir_conversations");
  check("retirée : plus rien à la voix", !list.text.includes("Site"), list.text);
}

await tony.c.removeAllChannels();
await anne.c.removeAllChannels();
for (const who of [tony, anne, carl, zed]) await admin.auth.admin.deleteUser(who.id);
console.log(bad ? `\n${bad} échec(s)` : "\ntout passe");
process.exit(bad ? 1 : 0);
