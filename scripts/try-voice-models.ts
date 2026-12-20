// node --experimental-strip-types scripts/try-voice-models.ts
import assert from "node:assert/strict";
import { absolute, forTarget, matchModel, providerOf, type Knob } from "../supabase/functions/voice/models.ts";

// Ce que publie un fil Claude, puis un fil Codex, du même PC.
const claude: Knob = {
  id: "model",
  name: "Model",
  currentValue: "default",
  options: [
    { value: "default", name: "Claude · Default" },
    { value: "codex:gpt-6.3-astra", name: "Codex · GPT-6.3 Astra" },
  ],
};
const codex: Knob = {
  id: "model",
  name: "Model",
  currentValue: "gpt-6.3-astra",
  options: [
    { value: "gpt-6.3-astra", name: "Codex · GPT-6.3 Astra" },
    { value: "claude:default", name: "Claude · Default" },
  ],
};

// La même liste, quel que soit le fil qui l'a publiée.
const values = (k: Knob) => absolute(k).options.map((o) => o.value).sort();
assert.deepEqual(values(claude), ["claude:default", "codex:gpt-6.3-astra"]);
assert.deepEqual(values(codex), ["claude:default", "codex:gpt-6.3-astra"]);
assert.equal(absolute(claude).currentValue, "claude:default");
assert.equal(absolute(codex).currentValue, "codex:gpt-6.3-astra");

// Sans autre fournisseur, l'étiquette dit à qui sont les modèles.
const alone: Knob = {
  id: "model",
  name: "Model",
  options: [{ value: "gpt-6.3-astra", name: "Codex · GPT-6.3 Astra" }],
};
assert.deepEqual(values(alone), ["codex:gpt-6.3-astra"]);
// Rien pour le dire : on ne devine pas.
const unknown: Knob = { id: "model", name: "Model", options: [{ value: "opus", name: "Opus" }] };
assert.deepEqual(values(unknown), ["opus"]);

// Ce que l'assistant vocal peut demander, sous les deux formes d'avant.
for (const k of [claude, codex]) {
  const opts = absolute(k).options;
  const one = (asked: string) => matchModel(asked, opts).map((o) => o.value);
  assert.deepEqual(one("default"), ["claude:default"]);
  assert.deepEqual(one("claude:default"), ["claude:default"]);
  assert.deepEqual(one("gpt-6.3-astra"), ["codex:gpt-6.3-astra"]);
  assert.deepEqual(one("codex:gpt-6.3-astra"), ["codex:gpt-6.3-astra"]);
  assert.deepEqual(one("GPT 6.3 Astra"), ["codex:gpt-6.3-astra"]);
  assert.deepEqual(one("fable"), []);
}

// Vers le fil visé : sans préfixe quand il nomme son fournisseur, pour les
// postes d'avant 0.7.1 ; préfixé pour changer de fournisseur.
assert.equal(forTarget("claude:default", "claude"), "default");
assert.equal(forTarget("codex:gpt-6.3-astra", "claude"), "codex:gpt-6.3-astra");
assert.equal(forTarget("codex:gpt-6.3-astra", "codex"), "gpt-6.3-astra");
assert.equal(forTarget("claude:default", "codex"), "claude:default");
assert.equal(forTarget("claude:default", null), "claude:default");
assert.equal(providerOf("codex:gpt-6.3-astra"), "codex");

console.log("models: ok");
