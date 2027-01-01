/**
 * Toute la série, d'un seul appel — sur la construction d'essai, ou sur une
 * autre (`BV_EXE`, ou `--release` pour celle du profil publié).
 *
 * `node scripts/e2e/all.mjs [--release] [--agent]`
 *
 * Supabase local démarré et `apply-sql.mjs` passé ; `playwright-core` installé
 * hors du dépôt (voir les en-têtes des bancs).
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

if (process.argv.includes("--release")) {
  process.env.BV_EXE = resolve("src-tauri/target/release/better-vibes.exe");
}
const agent = process.argv.includes("--agent") ? ["--agent"] : [];
const benches = [
  ["scripts/e2e/access.e2e.mjs"],
  ["scripts/e2e/phone.e2e.mjs"],
  ["scripts/e2e/windows.e2e.cjs"],
  ["scripts/e2e/split.e2e.cjs"],
  ["scripts/e2e/process.e2e.cjs"],
  ["scripts/e2e/structure.e2e.cjs"],
  ["scripts/e2e/grid.e2e.cjs"],
  ["scripts/e2e/quiet.e2e.cjs"],
  ["scripts/e2e/embed.e2e.cjs", ...agent],
  ["scripts/e2e/images.e2e.cjs"],
  ["scripts/e2e/browser.e2e.cjs", ...agent],
  ["scripts/e2e/tabs.e2e.cjs"],
  ["scripts/e2e/identity.e2e.cjs"],
  ["scripts/e2e/profile.e2e.cjs"],
  ["scripts/e2e/account.e2e.cjs"],
  ["scripts/e2e/desktop.e2e.mjs", ...agent],
];
// De vrais tours, toujours : seulement si on les a demandés.
if (agent.length) benches.push(["scripts/e2e/crew.e2e.cjs"]);
const failed = [];
for (const b of benches) {
  console.log(`\n── ${b.join(" ")}`);
  const r = spawnSync(process.execPath, b, { stdio: "inherit", env: { ANON: "x", ...process.env } });
  if (r.status !== 0) failed.push(b[0]);
}
console.log(failed.length ? `\nen échec : ${failed.join(", ")}` : "\ntoute la série passe");
process.exit(failed.length ? 1 : 0);
