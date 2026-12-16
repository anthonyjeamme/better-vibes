/**
 * Pose nos fichiers SQL sur le Supabase local, dans l'ordre où on les colle
 * dans le vrai.
 *
 * `node scripts/e2e/apply-sql.mjs` — après `supabase start`.
 *
 * Rejouable, comme les fichiers : c'est aussi ce qu'on vérifie en le relançant.
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const DB = "supabase_db_better-vibes-droits";
export const FILES = [
  "schema", "transcript", "extras", "config", "attachments",
  "inbox", "loop", "slack", "orgs", "access", "devices", "tunnels", "archive",
];

for (const f of FILES) {
  const r = spawnSync(
    "docker",
    ["exec", "-i", DB, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q"],
    { input: readFileSync(`supabase/${f}.sql`), encoding: "utf8" }
  );
  if (r.status !== 0) {
    console.log(`ÉCHEC ${f}.sql\n${r.stderr}`);
    process.exit(1);
  }
  console.log(`  ok  ${f}.sql`);
}
// PostgREST garde le schéma en mémoire : sans ça, les colonnes neuves n'existent pas pour lui.
spawnSync("docker", ["exec", "-i", DB, "psql", "-U", "postgres", "-d", "postgres", "-c", "notify pgrst, 'reload schema'"]);
