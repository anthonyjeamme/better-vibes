/**
 * Les droits, joués dans une vraie base.
 *
 * `node --experimental-strip-types scripts/try-access.ts`
 *
 * **Ce qu'on vérifie : les règles de `supabase/access.sql`, telles que
 * Postgres les applique.** Les fichiers SQL du dépôt sont chargés tels quels
 * dans un Postgres embarqué (PGlite), avec un faux `auth` qui lit le compte
 * connecté là où Supabase le pose. Puis on rejoue le cas réel : Tony tient un
 * mini PC avec trois projets, Anne n'a droit qu'à un seul, et ne lance aucune
 * commande.
 *
 * Une règle d'accès fausse ne casse rien de visible : elle laisse passer. Ce
 * banc est le seul endroit où « Anne ne voit pas la V3 » est une chose
 * vérifiée, et pas une chose qu'on croit.
 */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

let bad = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
}

const db = new PGlite();

// Ce que Supabase fournit et que nos fichiers supposent.
await db.exec(`
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean);
  create table storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$
    select (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1] $$;
  create publication supabase_realtime;
`);

for (const f of ["schema", "transcript", "extras", "config", "attachments", "inbox", "orgs", "access", "devices", "tunnels", "archive"]) {
  try {
    await db.exec(readFileSync(`supabase/${f}.sql`, "utf8"));
  } catch (e) {
    console.log(`FAIL chargement de ${f}.sql — ${(e as Error).message}`);
    process.exit(1);
  }
}
// Rejouable : c'est écrit en tête du fichier, autant que ce soit vrai.
try {
  await db.exec(readFileSync("supabase/access.sql", "utf8"));
  check("access.sql se rejoue", true);
} catch (e) {
  check("access.sql se rejoue", false, (e as Error).message);
}
try {
  await db.exec(readFileSync("supabase/devices.sql", "utf8"));
  check("devices.sql se rejoue", true);
} catch (e) {
  check("devices.sql se rejoue", false, (e as Error).message);
}

await db.exec(`
  grant usage on schema public, auth, storage to anon, authenticated, service_role;
  grant all on all tables in schema public to authenticated, service_role;
  grant all on all tables in schema storage to authenticated, service_role;
`);

const ID = {
  tony: "00000000-0000-0000-0000-000000000001",
  anne: "00000000-0000-0000-0000-000000000002",
  carl: "00000000-0000-0000-0000-000000000003",
  bob: "00000000-0000-0000-0000-000000000004",
  mini: "00000000-0000-0000-0000-000000000009",
} as const;
type Who = keyof typeof ID;

for (const [name, id] of Object.entries(ID))
  await db.query("insert into auth.users (id, email) values ($1, $2)", [id, `${name}@x.fr`]);

type Row = Record<string, any>;

/** Une requête faite par quelqu'un — ou par la clé de service (`null`). */
async function as(who: Who | null, sql: string, params: unknown[] = []): Promise<Row[]> {
  await db.exec(who ? "set role authenticated" : "set role service_role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [who ? ID[who] : ""]);
  await db.query("select set_config('request.jwt.claims', $1, false)", [
    who ? JSON.stringify({ sub: ID[who], email: `${who}@x.fr` }) : "",
  ]);
  try {
    return (await db.query(sql, params as any[])).rows as Row[];
  } finally {
    await db.exec("reset role");
  }
}

/** Refusé : une erreur, ou aucune ligne touchée. */
async function refused(who: Who | null, sql: string, params: unknown[] = []): Promise<boolean> {
  try {
    const r = await as(who, sql + (/returning/i.test(sql) ? "" : " returning *"), params);
    return r.length === 0;
  } catch {
    return true;
  }
}

const names = async (who: Who, table: string) =>
  (await as(who, `select name from ${table} order by name`)).map((r) => r.name).join(",");

// ─── Le décor : chacun a un profil, Tony a un mini PC et trois projets ───────

for (const who of Object.keys(ID) as Who[])
  if (who !== "mini")
    await as(who, "insert into profiles (id, email, name) values ($1, $2, $3)", [
      ID[who],
      `${who}@x.fr`,
      who === "anne" ? "Anne-Catherine" : "",
    ]);

const M = "10000000-0000-0000-0000-000000000001";
await as("tony", "insert into machines (id, name) values ($1, 'mini')", [M]);
const P: Record<string, string> = {};
const C: Record<string, string> = {};
for (const name of ["V3", "Site", "Maison"]) {
  const [p] = await as(
    "tony",
    "insert into projects (machine_id, local_id, name) values ($1, $2, $2) returning id",
    [M, name]
  );
  P[name] = p.id;
  const [c] = await as(
    "tony",
    "insert into conversations (project_id, local_id, title) values ($1, 'c1', $2) returning id",
    [p.id, `fil ${name}`]
  );
  C[name] = c.id;
}

const [{ create_org: ORG }] = await as("tony", "select create_org('Coq')");
for (const who of ["anne", "carl"] as const) {
  await as("tony", "insert into org_members (org_id, email) values ($1, $2)", [ORG, `${who}@x.fr`]);
  await as(who, "select claim_invites()");
}

// ─── Rôles ───────────────────────────────────────────────────────────────────

check(
  "un membre ne promeut personne",
  await refused("anne", "select set_member_role($1, 'anne@x.fr', 'admin')", [ORG])
);
await as("tony", "select set_member_role($1, 'carl@x.fr', 'admin')", [ORG]);
check(
  "le propriétaire promeut un admin",
  (await as("tony", "select role from org_members where email = 'carl@x.fr'"))[0].role === "admin"
);
check(
  "un admin ne promeut personne",
  await refused("carl", "select set_member_role($1, 'anne@x.fr', 'admin')", [ORG])
);
check(
  "le propriétaire ne se rétrograde pas par là",
  await refused("tony", "select set_member_role($1, 'tony@x.fr', 'member')", [ORG])
);
check(
  "un admin invite",
  !(await refused("carl", "insert into org_members (org_id, email) values ($1, 'zoe@x.fr')", [ORG]))
);
check(
  "un membre n'invite pas",
  await refused("anne", "insert into org_members (org_id, email) values ($1, 'yan@x.fr')", [ORG])
);
check(
  "un admin ne retire pas le propriétaire",
  await refused("carl", "delete from org_members where org_id = $1 and email = 'tony@x.fr'", [ORG])
);

// ─── Rien n'est ouvert par défaut ────────────────────────────────────────────

check("membre : aucune machine avant ouverture", (await names("anne", "machines")) === "");
check("membre : aucun projet avant ouverture", (await names("anne", "projects")) === "");
check("admin : aucun projet avant ouverture", (await names("carl", "projects")) === "");
check(
  "une demande sans droit est refusée",
  await refused("anne", "insert into requests (project_id, kind, payload) values ($1, 'message', '{}')", [
    P.Site,
  ])
);

// ─── Tony ouvre Site et Maison ; Anne reçoit « écrire » sur Site ─────────────

check(
  "un admin n'ouvre pas le projet d'un autre",
  await refused("carl", "insert into project_shares (project_id, org_id) values ($1, $2)", [P.Site, ORG])
);
await as("tony", "insert into project_shares (project_id, org_id) values ($1, $2)", [P.Site, ORG]);
await as("tony", "insert into project_shares (project_id, org_id) values ($1, $2)", [P.Maison, ORG]);
check(
  "un membre ne se donne pas de droit",
  await refused(
    "anne",
    "insert into project_access (project_id, org_id, user_id, level) values ($1, $2, $3, 2)",
    [P.Site, ORG, ID.anne]
  )
);
check(
  "un admin donne un droit",
  !(await refused(
    "carl",
    "insert into project_access (project_id, org_id, user_id, level) values ($1, $2, $3, 2)",
    [P.Site, ORG, ID.anne]
  ))
);
check(
  "pas de droit sur un projet qui n'est pas ouvert",
  await refused(
    "carl",
    "insert into project_access (project_id, org_id, user_id, level) values ($1, $2, $3, 2)",
    [P.V3, ORG, ID.anne]
  )
);
check(
  "pas de droit pour quelqu'un hors de l'organisation",
  await refused(
    "carl",
    "insert into project_access (project_id, org_id, user_id, level) values ($1, $2, $3, 2)",
    [P.Site, ORG, ID.bob]
  )
);

check("Anne voit la machine", (await names("anne", "machines")) === "mini");
check("Anne voit Site, et lui seul", (await names("anne", "projects")) === "Site", await names("anne", "projects"));
check(
  "Anne ne lit que les conversations de Site",
  (await as("anne", "select title from conversations")).map((r) => r.title).join() === "fil Site"
);
check("l'admin voit ce qui est ouvert, pas la V3", (await names("carl", "projects")) === "Maison,Site");
check("Tony voit tout", (await names("tony", "projects")) === "Maison,Site,V3");
check("un inconnu ne voit rien", (await names("bob", "projects")) === "" && (await names("bob", "machines")) === "");

// ─── Les demandes ────────────────────────────────────────────────────────────

const [req] = await as(
  "anne",
  `insert into requests (project_id, conversation_id, kind, payload, user_id, actor)
   values ($1, $2, 'message', '{"text":"bonjour"}', $3, $4) returning *`,
  [P.Site, C.Site, ID.anne, ID.tony]
);
check("la demande d'Anne arrive au compte de la machine", req?.user_id === ID.tony);
check("elle est signée Anne, quoi qu'elle ait écrit", req?.actor === ID.anne);
check("avec son nom", req?.actor_name === "Anne-Catherine", req?.actor_name);
check("et ses droits du moment", req?.rights?.level === 2 && req?.rights?.commands === false);
check(
  "Tony la lit",
  (await as("tony", "select id from requests where id = $1", [req.id])).length === 1
);
const [mine] = await as(
  "tony",
  "insert into requests (project_id, kind, payload) values ($1, 'note', '{}') returning *",
  [P.V3]
);
check("la demande de Tony est signée Tony, niveau 4", mine?.actor === ID.tony && mine?.rights?.level === 4);
check(
  "Anne ne voit que ses demandes",
  (await as("anne", "select id from requests")).map((r) => r.id).join() === req.id
);
check("l'admin ne voit pas les demandes des autres", (await as("carl", "select id from requests")).length === 0);

check(
  "Anne n'écrit pas dans la V3",
  await refused("anne", "insert into requests (project_id, kind, payload) values ($1, 'message', '{}')", [P.V3])
);
check(
  "ni dans une conversation de la V3 en passant par Site",
  await refused(
    "anne",
    "insert into requests (project_id, conversation_id, kind, payload) values ($1, $2, 'message', '{}')",
    [P.Site, C.V3]
  )
);
check(
  "Anne ne lance pas de commande",
  await refused("anne", "insert into requests (project_id, kind, payload) values ($1, 'command', '{}')", [
    P.Site,
  ])
);
check(
  "Anne n'approuve pas dans un enchaînement",
  await refused(
    "anne",
    `insert into requests (project_id, kind, payload) values ($1, 'chain', '{"action":"approve"}')`,
    [P.Site]
  )
);
check(
  "mais elle y écrit",
  !(await refused(
    "anne",
    `insert into requests (project_id, kind, payload) values ($1, 'chain', '{"action":"send"}')`,
    [P.Site]
  ))
);
check("Anne ne retire pas une demande en attente", await refused("anne", "delete from requests where id = $1", [req.id]));
await as("tony", "update requests set status = 'failed' where id = $1", [req.id]);
check("elle retire son échec", !(await refused("anne", "delete from requests where id = $1", [req.id])));
check(
  "l'admin écrit dans ce qui est ouvert",
  !(await refused("carl", "insert into requests (project_id, kind, payload) values ($1, 'message', '{}')", [
    P.Maison,
  ]))
);
check(
  "l'admin ne lance pas de commande d'office",
  await refused("carl", "insert into requests (project_id, kind, payload) values ($1, 'command', '{}')", [
    P.Maison,
  ])
);
check(
  "Tony lance ses commandes",
  !(await refused("tony", "insert into requests (project_id, kind, payload) values ($1, 'command', '{}')", [
    P.Maison,
  ]))
);

// ─── Décider : répondre à un plan, une permission ────────────────────────────

const [ask] = await as(
  "tony",
  "insert into asks (conversation_id, question) values ($1, 'Valider le plan ?') returning id",
  [C.Site]
);
const [askV3] = await as(
  "tony",
  "insert into asks (conversation_id, question) values ($1, 'secret') returning id",
  [C.V3]
);
check(
  "Anne lit la question de Site, pas celle de la V3",
  (await as("anne", "select id from asks")).map((r) => r.id).join() === ask.id
);
check("« écrire » ne suffit pas pour répondre", await refused("anne", "update asks set answer = 'oui' where id = $1", [ask.id]));
await as("carl", "update project_access set level = 3 where user_id = $1 and project_id = $2", [ID.anne, P.Site]);
check(
  "« décider » donné par l'admin au-dessus du plafond ne vaut rien",
  await refused("anne", "update asks set answer = 'oui' where id = $1", [ask.id])
);
check(
  "l'admin ne relève pas le plafond",
  await refused("carl", "update project_shares set max_level = 3 where project_id = $1", [P.Site])
);
await as("tony", "update project_shares set max_level = 3 where project_id = $1 and org_id = $2", [P.Site, ORG]);
check(
  "Anne ne réécrit pas la question",
  await refused("anne", "update asks set question = 'autre', answer = 'oui' where id = $1", [ask.id])
);
const [answered] = await as("anne", "update asks set answer = 'oui' where id = $1 returning *", [ask.id]);
check("plafond relevé : Anne répond", answered?.answer === "oui");
check("la réponse est signée", answered?.answered_by === ID.anne && answered?.answered_name === "Anne-Catherine");
check("pas à la V3", await refused("anne", "update asks set answer = 'oui' where id = $1", [askV3.id]));
check(
  "l'admin ne décide pas d'office",
  await refused("carl", "update asks set answer = 'non' where id = $1", [ask.id])
);
check(
  "Anne approuve maintenant dans un enchaînement",
  !(await refused(
    "anne",
    `insert into requests (project_id, kind, payload) values ($1, 'chain', '{"action":"approve"}')`,
    [P.Site]
  ))
);
check("Anne n'efface pas la question", await refused("anne", "delete from asks where id = $1", [ask.id]));

// ─── Les commandes : un droit à part, et un plafond à part ───────────────────

await as(
  "carl",
  "insert into project_access (project_id, org_id, user_id, level, commands) values ($1, $2, $3, 3, true)",
  [P.Maison, ORG, ID.anne]
);
check(
  "commandes données par l'admin, pas permises par Tony : refusé",
  await refused("anne", "insert into requests (project_id, kind, payload) values ($1, 'command', '{}')", [
    P.Maison,
  ])
);
await as("tony", "update project_shares set allow_commands = true where project_id = $1", [P.Maison]);
const [cmd] = await as(
  "anne",
  "insert into requests (project_id, kind, payload) values ($1, 'command', '{}') returning *",
  [P.Maison]
);
check("permises par Tony : accepté, et noté dans les droits", cmd?.rights?.commands === true);
check(
  "sans rendre les commandes de Site",
  await refused("anne", "insert into requests (project_id, kind, payload) values ($1, 'command', '{}')", [
    P.Site,
  ])
);

// ─── Deux organisations sur la même machine ──────────────────────────────────

const [{ create_org: ORG2 }] = await as("bob", "select create_org('Autre')");
check(
  "on n'ouvre pas à une organisation dont on n'est pas",
  await refused("tony", "insert into project_shares (project_id, org_id) values ($1, $2)", [P.V3, ORG2])
);
await as("bob", "insert into org_members (org_id, email) values ($1, 'tony@x.fr')", [ORG2]);
await as("tony", "select claim_invites()");
await as("tony", "insert into project_shares (project_id, org_id) values ($1, $2)", [P.V3, ORG2]);
check("l'autre organisation voit la V3, et elle seule", (await names("bob", "projects")) === "V3");
check("la première ne la voit toujours pas", (await names("carl", "projects")) === "Maison,Site");
check(
  "un admin ne voit pas les ouvertures d'une autre organisation",
  (await as("carl", "select 1 from project_shares where org_id = $1", [ORG2])).length === 0 &&
    (await as("bob", "select 1 from project_shares where org_id = $1", [ORG])).length === 0
);
check(
  "ni ses droits",
  (await as("bob", "select 1 from project_access")).length === 0
);
check(
  "ni ses membres",
  (await as("bob", "select 1 from org_members where org_id = $1", [ORG])).length === 0
);

// ─── Les images jointes ──────────────────────────────────────────────────────

await as("anne", "insert into storage.objects (bucket_id, name) values ('attachments', $1), ('attachments', $2)", [
  `${ID.anne}/to/${P.Site}/a.jpg`,
  `${ID.anne}/to/${ORG}/prive.jpg`,
]);
await as("carl", "insert into storage.objects (bucket_id, name) values ('attachments', $1)", [
  `${ID.carl}/c.jpg`,
]);
check(
  "on ne dépose pas dans le dossier d'un autre",
  await refused("anne", "insert into storage.objects (bucket_id, name) values ('attachments', $1)", [
    `${ID.tony}/x.jpg`,
  ])
);
check(
  "le poste rapatrie l'image d'une invitée pour son projet, et rien d'autre de son dossier",
  (await as("tony", "select name from storage.objects")).map((r) => r.name).join() === `${ID.anne}/to/${P.Site}/a.jpg`
);
check(
  "l'invitée ne lit pas celles des autres",
  (await as("anne", "select name from storage.objects")).every((r) => r.name.startsWith(ID.anne))
);
check(
  "l'autre organisation non plus",
  (await as("bob", "select name from storage.objects")).length === 0
);

await as("tony", "insert into storage.objects (bucket_id, name) values ('attachments', $1), ('attachments', $2)", [
  `${ID.tony}/out/${C.Site}/a.jpg`,
  `${ID.tony}/out/${C.V3}/a.jpg`,
]);
check(
  "l'invitée voit les captures de la conversation qu'elle lit, pas celles de la V3",
  (await as("anne", "select name from storage.objects where name like '%/out/%'")).map((r) => r.name).join() ===
    `${ID.tony}/out/${C.Site}/a.jpg`
);
check(
  "une capture rangée sous un faux propriétaire ne s'ouvre pas",
  !(await as("anne", "select public.may_see_capture($1)", [[ID.carl, "out", C.Site]]))[0].may_see_capture
);

// ─── Une machine d'organisation ──────────────────────────────────────────────

check("un membre ne tire pas de code", await refused("anne", "select create_pairing($1)", [ORG]));
const [{ create_pairing: code }] = await as("carl", "select create_pairing($1)", [ORG]);
check("un admin tire un code", /^[0-9A-F]{5}-[0-9A-F]{5}$/.test(code), code);
check(
  "personne n'échange le code à la place du serveur",
  await refused("carl", "select redeem_pairing($1, $2, 'srv')", [code, ID.carl])
);
check("un mauvais code est refusé", await refused(null, "select redeem_pairing('AAAAA-AAAAA', $1, 'srv')", [ID.mini]));
await as(null, "select redeem_pairing($1, $2, 'srv')", [code.toLowerCase().replace("-", " "), ID.mini]);
check("un code ne sert qu'une fois", await refused(null, "select redeem_pairing($1, $2, 'srv')", [code, ID.bob]));

const M2 = "10000000-0000-0000-0000-000000000002";
const [srv] = await as(
  "mini",
  "insert into machines (id, name, org_id) values ($1, 'srv', $2) returning org_id",
  [M2, ORG2]
);
check("la machine appartient à l'organisation du code, pas à celle qu'elle dit", srv?.org_id === ORG);
const [intra] = await as(
  "mini",
  "insert into projects (machine_id, local_id, name) values ($1, 'intra', 'Intranet') returning id",
  [M2]
);
check("un PC personnel n'a pas d'organisation", (await as("tony", "select org_id from machines where id = $1", [M]))[0].org_id === null);
check("les admins voient les projets de leur machine", (await names("carl", "projects")) === "Intranet,Maison,Site");
check("pas les membres", (await names("anne", "projects")) === "Maison,Site");
check("pas l'autre organisation", (await names("bob", "projects")) === "V3");
check(
  "un admin ouvre un projet de la machine de son organisation",
  !(await refused("carl", "insert into project_shares (project_id, org_id) values ($1, $2)", [intra.id, ORG]))
);
check(
  "la machine ne lit pas les projets des autres",
  (await names("mini", "projects")) === "Intranet"
);
check("un membre ne révoque pas", await refused("anne", "select revoke_machine($1)", [ID.mini]));
await as("carl", "select revoke_machine($1)", [ID.mini]);
check("révoquée : ce qu'elle publiait a disparu", (await names("carl", "projects")) === "Maison,Site");
check(
  "révoquée : elle ne publie plus",
  await refused("mini", "insert into machines (id, name) values ($1, 'srv')", [M2])
);
check("révoquée : elle ne lit plus", (await as("mini", "select 1 from machines")).length === 0);

// ─── Les clés des appareils : ce que le poste lit pour décider seul ─────────

/** Une clé publique de forme valide (87 caractères base64url), distincte par graine. */
const pub = (seed: string) => ("B" + seed.repeat(87)).slice(0, 87);
await as("tony", "insert into device_keys (name, public_key) values ('tel Tony', $1)", [pub("t")]);
const [anneKey] = await as(
  "anne",
  "insert into device_keys (name, public_key) values ('tel Anne', $1) returning id",
  [pub("a")]
);
await as("bob", "insert into device_keys (name, public_key) values ('tel Bob', $1)", [pub("b")]);
check(
  "une clé ne se dépose pas au nom d'un autre",
  await refused("anne", "insert into device_keys (user_id, public_key) values ($1, $2)", [ID.tony, pub("x")])
);
check(
  "une clé mal formée est refusée",
  await refused("anne", "insert into device_keys (public_key) values ('pas-une-cle')")
);
check(
  "chacun ne voit que ses clés",
  (await as("anne", "select name from device_keys")).map((r) => r.name).join() === "tel Anne"
);

/** Ce que lit le poste : ses droits, et les clés qui vont avec. */
const trust = async (who: Who, m = M) => {
  const rights = (await as(who, "select * from machine_rights($1)", [m])) as Row[];
  const keys = (await as(who, "select * from machine_keys($1)", [m])) as Row[];
  return rights.flatMap((r) =>
    keys.filter((k) => k.user_id === r.user_id).map((k): Row => ({ ...r, public_key: k.public_key }))
  );
};
const t = await trust("tony");
const of = (key: string, project: string) =>
  t.find((r) => r.public_key === pub(key) && r.project_id === P[project]);
check("le poste connaît sa propre clé, niveau 4, sur chaque projet", ["V3", "Site", "Maison"].every((p) => of("t", p)?.level === 4 && of("t", p)?.commands === true));
check("il connaît Anne sur Site, au niveau que la base lui donne", of("a", "Site")?.level === 3, JSON.stringify(of("a", "Site")));
check("avec son nom", of("a", "Site")?.user_name === "Anne-Catherine");
check("et ses commandes sur Maison, sous le plafond", of("a", "Maison")?.commands === true && of("a", "Maison")?.level === 2, JSON.stringify(of("a", "Maison")));
check("mais pas sur la V3", !of("a", "V3"));
check(
  "Bob, d'une autre organisation, n'y est que pour la V3 qu'on lui a ouverte",
  !!of("b", "V3") && !t.some((r) => r.public_key === pub("b") && r.project_id !== P.V3)
);
check(
  "les droits d'un membre sans clé sont lus aussi (pour le relais vocal)",
  (await as("tony", "select * from machine_rights($1)", [M])).some((r) => r.user_id === ID.carl)
);
check(
  "personne d'autre ne lit la liste du poste",
  (await trust("anne")).length === 0 &&
    (await as("carl", "select * from machine_rights($1)", [M])).length === 0 &&
    (await as("anne", "select * from machine_keys($1)", [M])).length === 0
);
check("un compte ne lit pas les clés des relais", await refused("anne", "select * from relay_keys"));
await as(null, "insert into relay_keys (name, public_key) values ('vocal', $1)", [pub("r")]);
check(
  "le poste reconnaît le relais, sans compte",
  (await as("tony", "select * from machine_keys($1)", [M])).some((k) => k.public_key === pub("r") && k.user_id === null)
);
check("une machine révoquée ne la lit plus", (await as("mini", "select * from machine_keys($1)", [M2])).length === 0);
check("on ne révoque pas la clé d'un autre", await refused("tony", "select revoke_device($1)", [anneKey.id]));
await as("anne", "select revoke_device($1)", [anneKey.id]);
check("une clé révoquée sort de la liste", !(await trust("tony")).some((r) => r.public_key === pub("a")));
await as("anne", "insert into device_keys (name, public_key) values ('tel Anne 2', $1)", [pub("c")]);

// ─── Archiver : qui peut écrire peut archiver ─────────────────────────────────

check(
  "Anne (écrire sur Site) demande d'archiver une conversation de Site",
  !(await refused("anne", "insert into requests (project_id, conversation_id, kind, payload) values ($1, $2, 'archive', '{}')", [P.Site, C.Site]))
);
check(
  "pas une de la V3",
  await refused("anne", "insert into requests (project_id, conversation_id, kind, payload) values ($1, $2, 'unarchive', '{}')", [P.V3, C.V3])
);
await as("tony", "update conversations set archived_at = now() where id = $1", [C.Site]);
check(
  "la marque d'archive se lit avec la conversation",
  (await as("anne", "select archived_at from conversations where id = $1", [C.Site]))[0]?.archived_at != null
);

// ─── Partir ──────────────────────────────────────────────────────────────────

await as("tony", "delete from org_members where org_id = $1 and email = 'anne@x.fr'", [ORG]);
check("retirée de l'organisation : plus rien", (await names("anne", "projects")) === "" && (await names("anne", "machines")) === "");
check("et le poste ne connaît plus ses clés", !(await trust("tony")).some((r) => r.public_key === pub("c")));
check(
  "et plus aucune demande",
  await refused("anne", "insert into requests (project_id, kind, payload) values ($1, 'message', '{}')", [
    P.Site,
  ])
);
await as("tony", "insert into org_members (org_id, email) values ($1, 'anne@x.fr')", [ORG]);
await as("anne", "select claim_invites()");
check("revenue : ses anciens droits ne reviennent pas seuls", (await names("anne", "projects")) === "");
await as("tony", "delete from project_shares where project_id = $1 and org_id = $2", [P.Site, ORG]);
check("un projet refermé disparaît pour l'admin", (await names("carl", "projects")) === "Maison");

process.exit(bad ? 1 : 0);
