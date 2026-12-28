// L'outil vocal « archiver » sur un lot : une issue par conversation, un refus
// n'arrête pas les suivantes, et un appel à une seule garde ses phrases.
// Base et porte du poste simulées : aucun compte Supabase ni réseau.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";

const P = "11111111-1111-1111-1111-111111111111";
const P2 = "22222222-2222-2222-2222-222222222222";
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const now = new Date().toISOString();

function world(opts: { door: "ok" | "none"; pcAlive: boolean; pcHandles: boolean }) {
  const tables: Record<string, any[]> = {
    conversations: [
      { id: id(1), project_id: P, title: "Login", state: "ready" },
      { id: id(2), project_id: P, title: "Tunnel", state: "running" },
      { id: id(3), project_id: P, title: "Plan mobile", state: "waiting" },
      { id: id(4), project_id: P, title: "", state: "ready" },
      { id: id(5), project_id: P2, title: "Ailleurs", state: "ready" },
    ],
    projects: [{ id: P, machine_id: "m", name: "V" }],
    machines: [{ id: "m", name: "PC", last_seen: opts.pcAlive ? now : "2020-01-01T00:00:00Z" }],
    requests: [] as any[],
  };
  const relayed: string[] = [];
  const db = {
    auth: {},
    from(table: string) {
      const filters: [string, unknown, "eq" | "in"][] = [];
      const rows = () =>
        tables[table].filter((r) =>
          filters.every(([k, v, op]) => (op === "eq" ? r[k] === v : (v as unknown[]).includes(r[k])))
        );
      const q: any = {
        select: () => q,
        eq: (k: string, v: unknown) => (filters.push([k, v, "eq"]), q),
        in: (k: string, v: unknown[]) => (filters.push([k, v, "in"]), q),
        maybeSingle: async () => ({ data: rows()[0] ?? null }),
        then: (ok: any) => ok({ data: rows(), error: null }),
        insert(row: any) {
          const r = { id: `r${tables.requests.length}`, status: "pending", result: null, ...row };
          tables.requests.push(r);
          return { select: () => ({ single: async () => ({ data: r, error: null }) }) };
        },
      };
      return q;
    },
  };
  // Le poste traite ce qu'on dépose dans la base, comme `bridge.ts` : refuse
  // ce qu'il voit occupé, efface le reste une fois fait.
  if (opts.pcHandles) {
    const tick = setInterval(() => {
      for (const r of [...tables.requests]) {
        if (r.status !== "pending") continue;
        if (r.conversation_id === id(4)) Object.assign(r, { status: "failed", result: { error: "pas archivée : elle attend une réponse" } });
        else tables.requests.splice(tables.requests.indexOf(r), 1);
      }
    }, 300);
    tick.unref();
  }
  const relay = async (_u: unknown, _a: string, _m: string, body: { conversation_id: string }) => {
    if (opts.door === "none") return null;
    relayed.push(body.conversation_id);
    return body.conversation_id === id(4) ? { ok: false, error: "pas archivée : elle attend une réponse" } : { ok: true, result: null, accepted: false };
  };
  const path = "supabase/functions/voice/index.ts";
  const js = stripTypeScriptTypes(readFileSync(path, "utf8")).replace(/^import [^;]+;/gm, "").replace(/^export /gm, "");
  const voice = runInNewContext(js + "\n;({ call, TOOLS })", {
    Deno: { env: { get: () => "" }, serve() {} },
    createClient: () => db,
    relay,
    setTimeout,
    console,
  }, { filename: path });
  return { voice, db, tables, relayed };
}

// Par la porte : un lot mêlé, une ligne par conversation, dans l'ordre.
{
  const { voice, db, relayed } = world({ door: "ok", pcAlive: true, pcHandles: false });
  const all = [id(1), id(2), id(3), id(4), id(5), "pas-un-id", id(1)];
  const out: string = await voice.call(db, "archiver", { conversation_ids: all });
  const lines = out.split("\n");
  assert.equal(lines[0], "1 archivée sur 6, 3 refusées, 2 introuvables.");
  assert.equal(lines[1], "- « Login » : archivée.");
  assert.equal(lines[2], "- « Tunnel » : refusée, elle est en cours.");
  assert.equal(lines[3], "- « Plan mobile » : refusée, elle est en attente d'une réponse.");
  assert.equal(lines[4], "- « Sans titre » : refusée. Le PC a refusé : pas archivée : elle attend une réponse");
  assert.equal(lines[5], "- « Ailleurs » : introuvable (projet introuvable).");
  assert.equal(lines[6], "- [conversation_id: pas-un-id] : introuvable.");
  assert.equal(lines.length, 7, "le doublon n'est traité qu'une fois");
  // Rien d'occupé n'est envoyé au poste.
  assert.deepEqual(relayed, [id(1), id(4)]);
}

// Par la base, PC allumé : on attend le poste une fois pour tout le lot.
{
  const { voice, db, tables } = world({ door: "none", pcAlive: true, pcHandles: true });
  const t = Date.now();
  const out: string = await voice.call(db, "archiver", { conversation_ids: [id(1), id(4)] });
  assert.ok(Date.now() - t < 5_000, "un seul tour d'attente, pas un par conversation");
  assert.match(out, /^1 archivée sur 2, 1 refusée\./);
  assert.match(out, /« Login » : archivée\./);
  assert.match(out, /« Sans titre » : refusée\. Le PC a refusé : pas archivée/);
  assert.equal(tables.requests.filter((r) => r.status === "pending").length, 0);
}

// PC éteint : demandées, elles se feront à sa réouverture.
{
  const { voice, db, tables } = world({ door: "none", pcAlive: false, pcHandles: false });
  const out: string = await voice.call(db, "archiver", { conversation_ids: [id(1), id(2)] });
  assert.match(out, /^0 archivée sur 2, 1 en attente du PC, 1 refusée\./);
  assert.match(out, /« Login » : demandée, le PC est éteint/);
  assert.equal(tables.requests.length, 1);
}

// Garde-fous du lot.
{
  const { voice, db } = world({ door: "ok", pcAlive: true, pcHandles: false });
  await assert.rejects(voice.call(db, "archiver", { conversation_ids: [] }), /vide/);
  await assert.rejects(voice.call(db, "archiver", { conversation_ids: "x" }), /liste/);
  await assert.rejects(
    voice.call(db, "archiver", { conversation_ids: Array.from({ length: 31 }, (_, i) => id(100 + i)) }),
    /30 au plus/
  );
}

// Une seule : mêmes phrases qu'avant, et un refus reste une erreur.
{
  const { voice, db } = world({ door: "ok", pcAlive: true, pcHandles: false });
  assert.equal(
    await voice.call(db, "archiver", { conversation_id: id(1) }),
    "« Login » est archivée : elle sort de la liste, rien n'est perdu."
  );
  await assert.rejects(voice.call(db, "archiver", { conversation_id: id(2) }), /Pas archivée : « Tunnel » est en cours\./);
  await assert.rejects(voice.call(db, "archiver", { conversation_id: id(9) }), /Conversation introuvable/);
  assert.equal(await voice.call(db, "desarchiver", { conversation_id: id(1) }), "« Login » revient dans la liste.");
}

// La description dit le lot et met en garde contre « tout ce qui est prêt ».
{
  const { voice } = world({ door: "ok", pcAlive: true, pcHandles: false });
  const tool = voice.TOOLS.find((t: { name: string }) => t.name === "archiver");
  assert.ok(tool.inputSchema.properties.conversation_ids);
  assert.match(tool.description, /un seul appel/);
  assert.match(tool.description, /n'archive jamais tout ce qui est prêt/);
}
console.log("archiver en lot : ok");
