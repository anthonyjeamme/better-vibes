// Rejoue les événements IPC dans les vrais magasins et lit la ligne ainsi
// publiée avec les deux outils vocaux. Aucun compte Supabase ni fenêtre Tauri.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { LateLink } from "../src/lib/lateLink.ts";
import { CatchUp } from "../src/lib/catchUp.ts";
import { isCrew } from "../src/lib/crew.ts";
import { fixImageLinks, imagePaths } from "../src/lib/agentImages.ts";

const dir = mkdtempSync(join(tmpdir(), "bv-turns-"));
const file = join(dir, "transcript.json");
const key = "test";
const id = "12345678-1234-1234-1234-123456789012";
const row = { id, title: "Enquête", state: "ready", project_id: "p", transcript: [] as { t: string }[], last_reply: "" };
const tables = {
  conversations: [row], asks: [],
  projects: [{ id: "p", machine_id: "m", name: "V3" }],
  machines: [{ id: "m", name: "PC fixe", last_seen: "2020-01-01" }],
};
const db = {
  auth: { getSession: async () => ({ data: {} }) },
  from(table: string) {
    return {
      data: tables[table as keyof typeof tables],
      select() { return this }, order() { return this }, limit() { return this },
      eq() { return this }, is() { return this },
      maybeSingle() { return { data: row } },
      update(patch: any) {
        return { async eq() {
          if (patch.transcript) await new Promise(resolve => setImmediate(resolve));
          if (patch.last_reply) assert.ok(patch.transcript.at(-1)?.t.endsWith(patch.last_reply));
          Object.assign(row, patch);
          return { error: null };
        }};
      },
    };
  },
};

const handlers = new Map<string, Function[]>();
function emit(name: string, ...args: unknown[]) {
  for (const f of handlers.get(name) ?? []) f(key, ...args);
}
const sent: string[] = [];
const agentIpc = new Proxy({
  start: async () => ({ resumed: true }),
  said: async () => {},
  prompt: async (_project: string, _key: string, text: string) => {
    sent.push(text);
    if (sent.length === 1) {
      emit("onTurnStart", true);
      setImmediate(() => emit("onTurnEnd", { ok: true, spontaneous: true, text: "" }));
      throw new Error("un tour est déjà en cours");
    }
    emit("onTurnStart", false);
    emit("onTurnEnd", { ok: true, spontaneous: false, text: "" });
  },
}, {
  get(target, prop: string) {
    return target[prop as keyof typeof target] ?? (async (f: Function) => {
      handlers.set(prop, [...(handlers.get(prop) ?? []), f]);
    });
  },
});
const warnings: unknown[] = [];
const env = {
  agentIpc, console: { warn: (...args: unknown[]) => warnings.push(args) }, LateLink, isCrew, CatchUp, fixImageLinks, imagePaths, COLD_TTL: 0, MAIN: key, errorText: (e: Error) => e.message ?? String(e),
  localStorage: { getItem: () => null, setItem() {} },
  listen: async () => {}, subscribe() {}, planSpent() {},
  links: new Map([[key, { project: "p", row: id }]]), remote: { client: () => db },
  // L'activité en direct (`activityCast.ts`) : sans projet connu, rien ne part.
  projectRows: new Map(), castActivity: async () => {},
  async invoke(cmd: string, args: any) {
    if (cmd === "agent_turning") return {};
    if (cmd === "transcript_read") return JSON.parse(readFileSync(file, "utf8"));
    if (cmd === "transcript_write") return writeFileSync(file, JSON.stringify(args.entries));
    throw new Error(cmd);
  },
};
// Les dépendances natives sont fournies par le contexte de chaque module.
function load(path: string, names: string, deps = {}) {
  const js = stripTypeScriptTypes(readFileSync(path, "utf8"))
    .replace(/^import [^;]+;/gm, "").replace(/^export /gm, "");
  return runInNewContext(js + "\n;({" + names + "})", { ...env, ...deps }, { filename: path });
}
const stream = () => load("src/store/agentStream.ts", "streamOf,stateOf,writing");
try {
  writeFileSync(file, "[]");
  const pc = stream();
  await pc.streamOf(key).start("p");
  const thread = load("src/store/thread.ts", "replied,idle,late,seed");
  const bridge = load("src/store/bridge.ts", "listenTurns,stateWrites,questions,pending", { thread });
  bridge.listenTurns();
  const settle = async () => Promise.all([bridge.stateWrites.get(key), pc.writing.get(key)]);
  const reply = (text: string, spontaneous = true, remaining = 0) => {
    emit("onTurnStart", spontaneous);
    assert.equal(pc.stateOf(key).status, "busy");
    emit("onEvent", { kind: "text", text });
    emit("onTurnEnd", { ok: true, text, spontaneous, remaining,
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
  };
  reply("Trois relevés en cours", false);
  for (const waiting of [bridge.questions, bridge.pending]) {
    waiting.set("q", { conversation: key });
    reply("encore en attente");
    await settle();
    assert.equal(row.state, "waiting");
    waiting.clear();
  }
  emit("onTurnStart", true);
  reply("suite", true, 1);
  await settle();
  assert.equal(row.state, "running");
  assert.equal(pc.stateOf(key).inFlight, 1);
  emit("onTurnEnd", { ok: true, text: "", spontaneous: true, remaining: 0 });
  emit("onTurnStart", true);
  emit("onTurnStart", true);
  for (const [turnId, text] of [["a", "pre"], ["b", "second"], ["a", "mier"]]) {
    emit("onEvent", { kind: "text", turnId, text });
  }
  emit("onTurnEnd", { ok: true, spontaneous: true, text: "second", remaining: 1 });
  emit("onTurnEnd", { ok: true, spontaneous: true, text: "premier", remaining: 0 });
  assert.equal(pc.stateOf(key).entries.at(-1).text, "premier");
  await pc.streamOf(key).prompt("message humain");
  assert.deepEqual(sent, ["message humain", "message humain"]);
  assert.equal(pc.stateOf(key).entries.filter((e: { kind: string }) => e.kind === "user").length, 1);
  assert.equal(pc.stateOf(key).inFlight, 0);
  reply("a".repeat(8100));
  reply("réponse finale");
  await settle();
  assert.equal(row.state, "ready");
  assert.equal(pc.stateOf(key).usage.turns, 6);
  assert.equal(pc.stateOf(key).inFlight, 0);
  assert.equal(row.last_reply, "réponse finale");
  const reopened = stream();
  await reopened.streamOf(key).start("p");
  assert.equal(reopened.stateOf(key).entries.at(-1).text, "réponse finale");
  const restarted = load("src/store/thread.ts", "seed");
  await restarted.seed(key);
  assert.ok(row.transcript[row.transcript.length - 1].t.endsWith("réponse finale"));
  const voice = load("supabase/functions/voice/index.ts", "seeConversations,readConversation", {
    Deno: { env: { get: () => "" }, serve() {} }, createClient: () => db,
  });
  assert.match(await voice.seeConversations(db, {}), /réponse finale/);
  assert.match(await voice.readConversation(db, { conversation_id: id }), /réponse finale/);
  assert.match(await voice.seeConversations(db, { recherche: "finale" }), /V3 sur PC fixe/);
  assert.deepEqual(warnings, []);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
