import { deadCode, guardFetch, refreshTokenOf, type DeadStore } from "../src/lib/deadSession.ts";

/**
 * Une session morte ne boucle plus : le refus est reconnu, le jeton retenu, et
 * il ne repart plus jamais sur le réseau.
 */

let failed = 0;
function check(name: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "RATÉ"} ${name}`);
}

const URL_REFRESH = "https://x.supabase.co/auth/v1/token?grant_type=refresh_token";
const body = JSON.stringify({ refresh_token: "abc123def456" });

check("le jeton d'un renouvellement est lu", refreshTokenOf(URL_REFRESH, body) === "abc123def456");
check("un autre appel n'a pas de jeton", refreshTokenOf("https://x.supabase.co/auth/v1/token?grant_type=password", body) === null);
check("refresh_token_not_found : morte", deadCode(400, { error_code: "refresh_token_not_found" }) === "refresh_token_not_found");
check("session_not_found sur /user : morte", deadCode(403, { error_code: "session_not_found" }) === "session_not_found");
check("mauvais mot de passe : pas une session morte", deadCode(400, { error_code: "invalid_credentials" }) === null);
check("une panne du serveur : pas morte", deadCode(503, { error_code: "refresh_token_not_found" }) === null);

const seen = new Set<string>();
const store: DeadStore = { has: (t) => seen.has(t), add: (t) => void seen.add(t) };
let calls = 0;
let dead = 0;
const server = (async () => {
  calls++;
  return new Response(JSON.stringify({ code: 400, error_code: "refresh_token_not_found" }), { status: 400 });
}) as typeof fetch;
const f = guardFetch(server, store, () => dead++);

const run = async () => {
  const r1 = await f(URL_REFRESH, { method: "POST", body });
  check("premier refus : il part au serveur", calls === 1 && r1.status === 400);
  check("premier refus : prévenu", dead === 1);
  check("premier refus : le jeton est retenu", seen.has("abc123def456"));
  for (let i = 0; i < 10; i++) await f(URL_REFRESH, { method: "POST", body });
  check("dix redemandes : aucune ne part au serveur", calls === 1);
  const again = await f(URL_REFRESH, { method: "POST", body });
  const j = (await again.json()) as { error_code?: string };
  check("la réponse rendue sur place dit le même refus", again.status === 400 && j.error_code === "refresh_token_not_found");

  const ok = guardFetch((async () => new Response("{}", { status: 200 })) as typeof fetch, store, () => dead++);
  const before = dead;
  await ok(URL_REFRESH, { method: "POST", body: JSON.stringify({ refresh_token: "neuf" }) });
  check("un jeton neuf qui marche : rien à signaler", dead === before);

  if (failed) {
    console.log(`\n${failed} échec(s)`);
    process.exit(1);
  }
  console.log("\ntout passe");
};
void run();
