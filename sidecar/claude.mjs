// Le pont entre la brique `agents` (Rust) et le SDK Claude Agent.
//
// Une ligne JSON par message, sur l'entrée et la sortie standard, sans champ
// `jsonrpc` (même forme que `codex app-server`). Ce programme **ne traduit
// rien** : il relaie les messages du SDK tels quels (`sdk`), et c'est la
// brique qui les lit (`crates/agents/src/claude/translate.rs`). Ce qui est
// testable reste donc en Rust, et ce fichier reste petit.
//
// Rust → ici (demandes, avec `id`) :
//   open {cwd, model?, effort?, resume?, fork?, mcpServers,
//         disallowedTools, only?, claudePath, persist?} → {sessionId, models, commands}
//   prompt {text, context?}                            → {}   (la fin arrive par `sdk` result)
//   steer {text}                                       → {outcome: injected|promptRequired}
//   interrupt                                          → {}
//   set_model {model} · set_effort {effort}            → {}
//   close                                              → {}  puis sortie
// Ici → Rust :
//   notification `sdk` {message}                       — chaque message du SDK
//   demande `can_use_tool` {toolName, input, toolUseID, title?, description?, decisionReason?, blockedPath?}
//                                                      → {behavior: allow|deny, message?}
//   demande `elicitation` {serverName, message, mode, requestedSchema}
//                                                      → {action, content?}
//
// **Sur le forfait, jamais sur une clé.** `ANTHROPIC_API_KEY` et
// `ANTHROPIC_AUTH_TOKEN` sont retirées de l'environnement de Claude Code :
// présentes, elles feraient payer à l'usage (ou passer par un autre compte) ce
// que l'abonnement couvre. Le jeton de connexion n'est ni lu ni touché ici.

import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { forkSession, query } from "@anthropic-ai/claude-agent-sdk";

const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const log = (...a) => process.stderr.write(a.join(" ") + "\n");

// --- demandes vers Rust --------------------------------------------------------

let nextId = 1;
const waiting = new Map();
function ask(method, params) {
  const id = nextId++;
  out({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

// --- la file des messages de l'humain -------------------------------------------

/** Une file qu'on remplit à la main, lue par le SDK comme un itérable. */
class Inbox {
  items = [];
  wake = null;
  closed = false;
  push(m) {
    this.items.push(m);
    this.wake?.();
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift();
      if (this.closed) return;
      await new Promise((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

const userMessage = (blocks, priority) => ({
  type: "user",
  message: { role: "user", content: blocks },
  parent_tool_use_id: null,
  ...(priority ? { priority } : {}),
});

// --- la session -----------------------------------------------------------------

let session = null; // { q, inbox, running }

/** L'environnement de Claude Code : le nôtre, moins ce qui le sortirait du forfait. */
function agentEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    if (env[k]) {
      log(`[claude] ${k} retirée de l'environnement de l'agent : on reste sur le forfait`);
      delete env[k];
    }
  }
  // Variables qu'une session Claude parente exporte : sans les retirer, le
  // Claude Code qu'on lance croirait rejoindre la sienne.
  for (const k of [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
    "ELECTRON_RUN_AS_NODE",
  ])
    delete env[k];
  env.CLAUDE_CODE_ENTRYPOINT = "better-vibes";
  return env;
}

/** Chaque geste d'un agent autonome passe par l'atelier (`canUseTool`), même
 *  celui qu'une règle du dépôt autorise d'avance. Un refus, lui, reste un refus. */
const askAlways = async () => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" },
});

async function open(p) {
  let resume = p.resume ?? undefined;
  // Bifurquer : une copie de l'histoire du parent sous un nouvel identifiant,
  // puis on la rouvre comme la nôtre.
  if (resume && p.fork) {
    const forked = await forkSession(resume, { dir: p.cwd });
    resume = forked.sessionId;
  }
  // Une session neuve reçoit son identifiant **de nous**, tout de suite :
  // Claude Code ne le dirait qu'au premier message, et l'atelier le retient
  // dès l'ouverture pour rouvrir le fil après une fermeture.
  const sessionId = resume ?? randomUUID();
  const inbox = new Inbox();
  // Un tour coupé ne reprend **pas** tout seul : l'écran le dit, et un bouton
  // « Reprendre » rouvre un tour quand l'humain le décide.
  const env = agentEnv({});
  const options = {
    cwd: p.cwd,
    pathToClaudeCodeExecutable: p.claudePath,
    env,
    includePartialMessages: true,
    // Toujours `default` : chaque autorisation passe par `canUseTool`, et c'est
    // l'atelier qui tranche (« laisser faire » compris), relu à chaque demande.
    permissionMode: "default",
    systemPrompt: { type: "preset", preset: "claude_code" },
    // `only` : un agent autonome. Ses outils sont comptés, et rien n'arrive par
    // les réglages de la personne — ni connecteur, ni règle qui autorise.
    tools: p.only ?? { type: "preset", preset: "claude_code" },
    settingSources: p.only ? ["project"] : ["user", "project", "local"],
    ...(p.only ? { strictMcpConfig: true, hooks: { PreToolUse: [{ hooks: [askAlways] }] } } : {}),
    mcpServers: p.mcpServers ?? {},
    disallowedTools: p.disallowedTools ?? [],
    ...(p.model ? { model: p.model } : {}),
    ...(p.effort ? { effort: p.effort } : {}),
    ...(resume ? { resume } : { sessionId }),
    ...(p.persist === false ? { persistSession: false } : {}),
    thinking: { type: "adaptive", display: "summarized" },
    canUseTool: async (toolName, input, o) => {
      const answer = await ask("can_use_tool", {
        toolName,
        input,
        toolUseID: o.toolUseID,
        title: o.title,
        description: o.description,
        decisionReason: o.decisionReason,
        blockedPath: o.blockedPath,
      });
      if (answer?.behavior === "allow") {
        return { behavior: "allow", updatedInput: input, toolUseID: o.toolUseID };
      }
      return {
        behavior: "deny",
        message: answer?.message || "The user declined this tool call.",
        toolUseID: o.toolUseID,
        ...(answer?.interrupt ? { interrupt: true } : {}),
      };
    },
    onElicitation: async (request) => {
      const answer = await ask("elicitation", request);
      return answer ?? { action: "cancel" };
    },
    stderr: (line) => log("[claude stderr]", line.trimEnd()),
  };

  const q = query({ prompt: inbox, options });
  session = { q, inbox, running: 0, sessionId };

  // Les messages du SDK partent tels quels ; seul l'état « un tour tourne »
  // est tenu ici, pour savoir si un message peut se glisser.
  (async () => {
    try {
      for await (const m of q) {
        if (m.type === "system" && m.subtype === "init" && m.session_id) {
          session.sessionId = m.session_id;
        }
        if (m.parent_tool_use_id == null) {
          if (m.type === "stream_event" || m.type === "assistant") session.running ||= 1;
          if (m.type === "result") session.running = Math.max(0, session.running - 1);
        }
        out({ method: "sdk", params: { message: m } });
      }
    } catch (e) {
      log("[claude] le SDK s'est arrêté :", e?.stack || String(e));
      out({ method: "sdk", params: { message: { type: "bv_error", error: String(e?.message || e) } } });
    }
    process.exit(0);
  })();

  const init = await q.initializationResult();
  return {
    sessionId: session.sessionId,
    models: init.models ?? [],
    commands: init.commands ?? [],
    account: init.account ? { subscriptionType: init.account.subscriptionType ?? null } : null,
  };
}

/**
 * Les limites du forfait, telles que `/usage` les montre (5 heures, semaine,
 * par modèle), **sans envoyer de message**.
 *
 * ⚠ EXPÉRIMENTAL — le seul appel de ce genre, et il est ici seul exprès. Le
 * SDK le nomme lui-même `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` :
 * il peut changer de forme ou disparaître à n'importe quelle version. C'est
 * Claude Code qui interroge claude.ai avec sa propre connexion ; nous ne
 * lisons aucun jeton. S'il manque ou échoue, on rend `null` et l'atelier garde
 * ce que les tours rapportent (un état sans pourcentage).
 */
async function planUsage() {
  const fn = session?.q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof fn !== "function") return null;
  try {
    const u = await fn.call(session.q, { skipBehaviors: true });
    if (!u?.rate_limits_available || !u.rate_limits) return null;
    return u.rate_limits;
  } catch (e) {
    log("[claude] /usage indisponible :", String(e?.message || e));
    return null;
  }
}

const handlers = {
  open,
  async usage() {
    return { rateLimits: await planUsage() };
  },
  async prompt(p) {
    const blocks = [];
    if (p.context) blocks.push({ type: "text", text: `${p.context}\n---` });
    blocks.push({ type: "text", text: p.text });
    session.running++;
    session.inbox.push(userMessage(blocks));
    return {};
  },
  // `next` et pas `now` : `now` coupe l'outil en cours et le rapporte comme un
  // refus ; `next` attend qu'il ait fini, puis entre dans le même tour.
  async steer(p) {
    if (!session || session.running === 0) return { outcome: "promptRequired" };
    session.inbox.push(userMessage([{ type: "text", text: p.text }], "next"));
    return { outcome: "injected" };
  },
  async interrupt() {
    await session?.q.interrupt();
    return {};
  },
  async set_model(p) {
    await session.q.setModel(p.model);
    return {};
  },
  async set_effort(p) {
    await session.q.applyFlagSettings({ effortLevel: p.effort });
    return {};
  },
  async close() {
    session?.inbox.close();
    setTimeout(() => process.exit(0), 200);
    return {};
  },
};

// --- la boucle de lecture ---------------------------------------------------------

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    log("[claude] ligne illisible :", line.slice(0, 200));
    return;
  }
  // Une réponse de Rust à l'une de nos demandes.
  if (msg.id !== undefined && msg.method === undefined) {
    const done = waiting.get(msg.id);
    waiting.delete(msg.id);
    done?.(msg.error ? null : msg.result);
    return;
  }
  const handler = handlers[msg.method];
  if (!handler) {
    if (msg.id !== undefined) out({ id: msg.id, error: { code: -32601, message: `inconnu : ${msg.method}` } });
    return;
  }
  try {
    const result = await handler(msg.params ?? {});
    if (msg.id !== undefined) out({ id: msg.id, result });
  } catch (e) {
    if (msg.id !== undefined) out({ id: msg.id, error: { code: -32000, message: String(e?.message || e) } });
  }
});
// Rust a fermé notre entrée : l'application s'en va, nous aussi.
rl.on("close", () => {
  session?.inbox.close();
  setTimeout(() => process.exit(0), 200);
});
