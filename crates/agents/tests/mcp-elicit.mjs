// Un serveur MCP d'essai (stdio) avec un seul outil, `confirm`, qui demande
// une confirmation à l'humain (`elicitation/create`) avant de répondre.
// Sert à enregistrer le scénario `elicitation` (voir `src/testkit.rs`).
import { createInterface } from "node:readline";

// `jsonrpc` exigé : les clients MCP rejettent un message sans lui.
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const waiting = new Map();
let next = 1;

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  // Une réponse du client à notre demande de confirmation.
  if (m.id !== undefined && m.method === undefined) {
    waiting.get(m.id)?.(m.result ?? null);
    waiting.delete(m.id);
    return;
  }
  if (m.id === undefined) return; // notification
  switch (m.method) {
    case "initialize":
      return out({
        id: m.id,
        result: {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "essai", version: "1.0.0" },
        },
      });
    case "tools/list":
      return out({
        id: m.id,
        result: {
          tools: [
            {
              name: "confirm",
              description: "Demande une confirmation à l'humain, puis dit s'il a confirmé.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
    case "tools/call": {
      const id = `e${next++}`;
      const answer = new Promise((resolve) => waiting.set(id, resolve));
      out({
        id,
        method: "elicitation/create",
        params: {
          message: "Confirmer l'essai ?",
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: "Confirmer" } },
            required: ["confirm"],
          },
        },
      });
      const r = await answer;
      const ok = r?.action === "accept" && r?.content?.confirm === true;
      return out({ id: m.id, result: { content: [{ type: "text", text: ok ? "confirmé" : "refusé" }] } });
    }
    default:
      return out({ id: m.id, result: {} });
  }
});
