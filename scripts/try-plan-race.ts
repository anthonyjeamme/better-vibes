// node --experimental-strip-types scripts/try-plan-race.ts
//
// **Un plan apparaît entre la lecture et l'envoi** (kidgame, 21/12) : l'assistant
// vocal lit la conversation (« en cours », aucun plan), l'agent affiche son
// plan, puis l'assistant envoie. Avant, `envoyer` prenait le message comme
// réponse à ce plan, que l'humain n'avait jamais vu. On rejoue la scène sur
// une base en mémoire, des deux côtés : le connecteur, puis le poste.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verdict, type Pending, type State } from "../supabase/functions/voice/pending.ts";
import { NOT_AN_ANSWER, withPlanNote } from "../src/lib/planNote.ts";

// La base, réduite à ce qui compte : les demandes sans réponse, l'état.
const base = { asks: [] as (Pending & { answer: string | null })[], state: "running" as State };
const open = () => base.asks.filter((q) => q.answer === null);
const plan: Pending = { genre: "plan", text: "Il attend la validation d'un plan : « Entrer dans les maisons »." };
const where = "la conversation « kidgame »";

// 1. L'assistant lit : en cours, rien n'attend.
assert.equal(open().length, 0);
assert.equal(base.state, "running");

// 2. L'agent affiche son plan — après la lecture.
base.asks.push({ ...plan, answer: null });
base.state = "waiting";

// 3. L'assistant envoie : la décision se prend sur la base de maintenant.
const v = verdict(open(), base.state, where);
assert.equal(v.kind, "blocked", "un plan ouvert doit bloquer l'envoi");
if (v.kind === "blocked") {
  assert.match(v.say, /^Rien n'est parti, et aucun plan n'a été validé/);
  assert.ok(v.say.includes(plan.text), "le plan est rendu, pour être lu à l'humain");
  assert.match(v.say, /repondre/);
  assert.doesNotMatch(v.say, /[Pp]ris comme réponse/);
}
// Le plan attend toujours : personne n'y a répondu.
assert.equal(open().length, 1);
assert.equal(base.asks[0].answer, null);

// Une permission seule ne bloque pas, et la phrase dit que rien n'est validé.
const perm = verdict([{ genre: "permission", text: "Lancer npm ?" }], "waiting", where);
assert.equal(perm.kind, "sent");
if (perm.kind === "sent") assert.match(perm.note, /rien n'a été validé/);

// Une question ou une publication bloque aussi, sans parler de plan.
const q = verdict([{ genre: "question", text: "Quelle couleur ?" }], "waiting", where);
assert.equal(q.kind, "blocked");
if (q.kind === "blocked") assert.match(q.say, /^Rien n'est parti : /);

// Rien n'attend, agent au travail : le message part, et la phrase le dit.
const busy = verdict([], "running", where);
assert.equal(busy.kind, "sent");
if (busy.kind === "sent") {
  assert.match(busy.note, /se glisse dans son tour/);
  assert.match(busy.note, /rien n'a été validé/);
}

// 4. Côté poste : le connecteur a vérifié AVANT le plan, le message arrive
//    APRÈS. L'agent reçoit le message avec la mention, pas une réponse.
const msg = "Pour les intérieurs : portes vers le bas de l'écran.";
assert.equal(withPlanNote(msg, false), msg);
const told = withPlanNote(msg, true);
assert.ok(told.startsWith(msg));
assert.ok(told.endsWith(NOT_AN_ANSWER));
assert.match(NOT_AN_ANSWER, /n'est pas une réponse à ton plan/);

// 5. Garde-fous sur le code : `envoyer` n'écrit jamais dans `asks` — seul
//    `repondre` le fait —, et l'ancienne phrase ne revient pas.
const src = readFileSync("supabase/functions/voice/index.ts", "utf8");
assert.doesNotMatch(src, /[Pp]ris comme réponse/);
const writes = [...src.matchAll(/from\("asks"\)\s*\.(update|insert|upsert)\(/g)].map((m) => m.index!);
const fnAt = (i: number) => [...src.slice(0, i).matchAll(/\nasync function (\w+)/g)].pop()?.[1];
assert.deepEqual(
  writes.map(fnAt),
  ["respond"],
  "seul repondre (respond) écrit une réponse dans asks"
);
// Le poste passe bien par la mention, pour les deux chemins (glissé, tour neuf).
const bridge = readFileSync("src/store/bridge.ts", "utf8");
assert.equal((bridge.match(/withPlanNote\(/g) ?? []).length, 2);

console.log("plan apparu entre lecture et envoi : rien n'est validé, ok");
