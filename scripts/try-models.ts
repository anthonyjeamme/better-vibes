/**
 * Le fournisseur et la famille d'un modèle, déduits de son réglage.
 *
 * `node --experimental-strip-types scripts/try-models.ts`
 *
 * Ce qu'on vérifie : chaque valeur que les fournisseurs annoncent donne le
 * bon fournisseur et un nom court, et une valeur inconnue ne donne rien —
 * plutôt rien qu'un logo faux.
 */
import { familyOf } from "../src/lib/models.ts";

const cases: [string, string | null, string | null][] = [
  ["opus", null, "anthropic Opus"],
  ["claude-sonnet-5", null, "anthropic Sonnet"],
  ["haiku", null, "anthropic Haiku"],
  ["fable", null, "anthropic Fable"],
  ["default", "Default (Opus 5.5)", "anthropic Opus"],
  ["default", "Default (recommended)", "anthropic Claude"],
  ["gpt-6.3-astra", null, "openai Astra"],
  ["gpt-5.6-luna", null, "openai Luna"],
  ["codex:gpt-6-sol", null, "openai Sol"],
  ["claude:sonnet", null, "anthropic Sonnet"],
  ["mistral-large", null, null],
];

let failed = 0;
for (const [value, label, want] of cases) {
  const f = familyOf(value, label);
  const got = f ? `${f.maker} ${f.name}` : null;
  if (got !== want) {
    failed++;
    console.log(`ÉCHEC ${value} (${label}) → ${got}, attendu ${want}`);
  }
}
console.log(failed ? `${failed} échec(s)` : `ok  ${cases.length} modèles reconnus comme il faut`);
if (failed) process.exit(1);
