/**
 * Le poste, de bout en bout : sans fenêtre, appairé, piloté par une invitée.
 *
 * Avant : `supabase start`, `node scripts/e2e/apply-sql.mjs`, et l'application
 * construite pour l'essai —
 *
 *   pnpm tauri build --debug --no-bundle --config scripts/e2e/tauri.e2e.conf.json
 *
 * puis `node scripts/e2e/desktop.e2e.mjs` (`--agent` pour faire tourner un vrai
 * tour d'agent, `--idle 420` pour attendre sept minutes avant le dernier essai).
 *
 * **Ce qu'on vérifie, et qu'aucun autre banc ne peut voir.** `access.e2e.mjs`
 * joue le poste avec un compte ; ici c'est la vraie application qui tourne,
 * lancée comme sur un mini PC : `--background`, aucune fenêtre, un code
 * d'appairage sur la ligne de commande. Elle doit s'appairer, publier son
 * projet, exécuter ce qu'une invitée a le droit de demander — et le signer de
 * son nom.
 *
 * **Sans toucher à l'application installée.** L'essai porte un autre
 * identifiant (`dev.bettervibes.e2e`) : son dossier de réglages, ses sessions
 * et sa mémoire de navigateur sont à lui. Le projet est un dossier temporaire.
 */
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";

const WITH_AGENT = process.argv.includes("--agent");
const idleAt = process.argv.indexOf("--idle");
const IDLE_S = idleAt > 0 ? Number(process.argv[idleAt + 1]) : 0;

const EXE =
  process.env.BV_EXE ||
  join("src-tauri", "target", "debug", process.platform === "win32" ? "better-vibes.exe" : "better-vibes");
if (!existsSync(EXE)) {
  console.log(`Pas d'application d'essai (${EXE}) : voir l'en-tête de ce fichier.`);
  process.exit(1);
}

const env = Object.fromEntries(
  execSync("supabase status -o env", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)="(.*)"$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]])
);
const URL = env.API_URL;
const ANON = env.ANON_KEY;
const SERVICE = env.SERVICE_ROLE_KEY;

let bad = 0;
function check(name, ok, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20_000, step = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return null;
}

const admin = createClient(URL, SERVICE, { auth: { persistSession: false } });
const run = Date.now().toString(36);

async function account(name, display = "") {
  const email = `${name}-${run}@e2e.test`;
  const password = `pw-${run}-${name}`;
  const made = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (made.error) throw new Error(made.error.message);
  const c = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const s = await c.auth.signInWithPassword({ email, password });
  if (s.error) throw new Error(s.error.message);
  await c.from("profiles").upsert({ id: s.data.user.id, email, name: display });
  return { c, id: s.data.user.id, email, token: s.data.session.access_token };
}

// ─── Le décor ────────────────────────────────────────────────────────────────

const CONFIG =
  process.platform === "win32"
    ? join(process.env.APPDATA, "dev.bettervibes.e2e")
    : process.platform === "darwin"
      ? join(process.env.HOME, "Library", "Application Support", "dev.bettervibes.e2e")
      : join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME, ".config"), "dev.bettervibes.e2e");
const LOCAL = process.platform === "win32" ? join(process.env.LOCALAPPDATA, "dev.bettervibes.e2e") : null;
for (const d of [CONFIG, LOCAL]) if (d) rmSync(d, { recursive: true, force: true });
mkdirSync(CONFIG, { recursive: true });

const PROJECT = join(tmpdir(), `bv-e2e-${run}`);
mkdirSync(join(PROJECT, ".better-vibes"), { recursive: true });
execSync("git init -q", { cwd: PROJECT });
writeFileSync(join(PROJECT, "README.md"), "# Projet d'essai\n");
writeFileSync(
  join(PROJECT, ".better-vibes", "commands.json"),
  JSON.stringify({
    commands: [
      {
        id: "volet",
        name: "Volet",
        description: "Fait semblant de bouger un volet.",
        run: [process.execPath, "-e", "console.log('volet à ' + process.argv[1] + ' %')", "{position}"],
        params: [{ name: "position", type: "int", min: 0, max: 100 }],
      },
    ],
  })
);

const PID = "e2e-project";
writeFileSync(
  join(CONFIG, "projects.json"),
  JSON.stringify({
    projects: [
      { id: PID, path: PROJECT, name: "Intranet", status: "active", createdAt: Date.now(), lastOpenedAt: null, accent: 3, group: "" },
    ],
  })
);
writeFileSync(
  join(CONFIG, "prefs.json"),
  JSON.stringify({
    name: "Essai",
    remoteUrl: URL,
    remoteKey: ANON,
    remoteProjects: JSON.stringify([PID]),
    remoteMachineName: "mini-essai",
  })
);

const carl = await account("carl", "Carl");
const anne = await account("anne", "Anne-Catherine");
const ORG = (await carl.c.rpc("create_org", { org_name: `Coq ${run}` })).data;
await carl.c.from("org_members").insert({ org_id: ORG, email: anne.email });
await anne.c.rpc("claim_invites");
const code = (await carl.c.rpc("create_pairing", { o: ORG })).data;

// ─── Le poste démarre : sans fenêtre, avec son code ──────────────────────────

const app = spawn(EXE, ["--background", "--pair", code], { stdio: "ignore", detached: false });
let exited = null;
app.on("exit", (c) => (exited = c ?? -1));
const stop = () => {
  try {
    if (process.platform === "win32") execSync(`taskkill /PID ${app.pid} /T /F`, { stdio: "ignore" });
    else app.kill("SIGKILL");
  } catch {
    /* déjà parti */
  }
};
process.on("exit", stop);

try {
  const machine = await until(async () => {
    const r = await carl.c.from("machines").select("id,name,org_id,last_seen").eq("org_id", ORG);
    return r.data?.[0] ?? null;
  }, 60_000);
  check("sans fenêtre, le poste s'appaire et s'annonce", !!machine, exited !== null ? `l'application s'est arrêtée (code ${exited})` : "");
  if (!machine) throw new Error("pas de machine : la suite n'a pas de sens");
  check("sous le nom choisi, à l'organisation", machine.name === "mini-essai" && machine.org_id === ORG);
  const acct = await carl.c.from("machine_accounts").select("user_id,name").eq("org_id", ORG);
  check("avec une identité à elle", acct.data?.length === 1);

  const project = await until(async () => {
    const r = await carl.c.from("projects").select("id,name,commands").eq("machine_id", machine.id);
    return r.data?.[0]?.commands ? r.data[0] : null;
  }, 90_000);
  check("il publie son projet et ses commandes", project?.name === "Intranet" && project?.commands?.[0]?.id === "volet", JSON.stringify(project));
  if (!project) throw new Error("pas de projet publié");
  check("l'application tourne toujours, sans fenêtre", exited === null);

  // Un admin de l'organisation ouvre le projet, et donne « écrire » à Anne.
  check("Anne ne le voit pas encore", ((await anne.c.from("projects").select("id")).data ?? []).length === 0);
  {
    const s = await carl.c.from("project_shares").insert({ project_id: project.id, org_id: ORG, max_level: 3, allow_commands: true });
    check("l'admin ouvre le projet de la machine de son organisation", !s.error, s.error?.message);
    const a = await carl.c.from("project_access").insert({ project_id: project.id, org_id: ORG, user_id: anne.id, level: 2 });
    check("et donne « écrire » à Anne", !a.error, a.error?.message);
  }

  // Le pont finit de s'ouvrir : une demande déposée dans ces secondes-là n'est
  // prise qu'au balayage suivant, et ce n'est pas ce qu'on mesure ici.
  await sleep(8000);

  // ── Une note : écrite sur le disque du poste.
  const notesFile = join(PROJECT, ".better-vibes", "notes.md");
  {
    const t0 = Date.now();
    const r = await anne.c.from("requests").insert({ project_id: project.id, kind: "note", payload: { text: `note d'Anne ${run}` } });
    check("Anne dépose une note", !r.error, r.error?.message);
    const ok = await until(() => existsSync(notesFile) && readFileSync(notesFile, "utf8").includes(`note d'Anne ${run}`), 60_000);
    const ms = Date.now() - t0;
    check(`le poste l'écrit dans notes.md (${ms} ms)`, !!ok);
    // Le direct, pas le balayage de rattrapage (toutes les trente secondes).
    check("et tout de suite : la demande est arrivée en direct", !!ok && ms < 8_000, `${ms} ms`);
  }

  // ── Une commande : refusée par la base, puis lancée une fois le droit donné.
  const expires = () => new Date(Date.now() + 60_000).toISOString();
  {
    const no = await anne.c.from("requests").insert({ project_id: project.id, kind: "command", payload: { command: "volet", args: { position: 40 }, expires: expires() } });
    check("sans le droit, la commande ne part même pas", !!no.error);
    await carl.c.from("project_access").update({ commands: true }).eq("project_id", project.id).eq("user_id", anne.id);
    const yes = await anne.c
      .from("requests")
      .insert({ project_id: project.id, kind: "command", payload: { command: "volet", args: { position: 40 }, expires: expires() } })
      .select("id")
      .single();
    check("avec le droit, elle part", !yes.error, yes.error?.message);
    const t1 = Date.now();
    const done = await until(async () => {
      const r = await anne.c.from("requests").select("status,result").eq("id", yes.data.id).maybeSingle();
      return r.data && r.data.status !== "pending" ? r.data : null;
    }, 30_000);
    check(`le poste l'exécute et rend la sortie (${Date.now() - t1} ms)`, done?.status === "done" && String(done?.result?.stdout).includes("volet à 40 %"), JSON.stringify(done));
    const out = await anne.c
      .from("requests")
      .insert({ project_id: project.id, kind: "command", payload: { command: "volet", args: { position: 400 }, expires: expires() } })
      .select("id")
      .single();
    const refused = await until(async () => {
      const r = await anne.c.from("requests").select("status,result").eq("id", out.data.id).maybeSingle();
      return r.data && r.data.status !== "pending" ? r.data : null;
    }, 30_000);
    check("une valeur hors bornes est refusée par le poste", refused?.status === "failed", JSON.stringify(refused));
  }

  // ── Le connecteur vocal, jusqu'au poste.
  {
    const r = await fetch(`${URL}/functions/v1/voice`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${anne.token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "lancer_commande", arguments: { projet_id: project.id, commande: "volet", parametres: { position: 15 } } },
      }),
    });
    const text = (await r.json()).result?.content?.[0]?.text ?? "";
    check("à la voix : Anne lance le volet, le poste répond", text.includes("volet à 15 %"), text);
  }

  // ── Un vrai tour d'agent, demandé par Anne.
  if (WITH_AGENT) {
    const local = `c${Date.now().toString(36)}m`;
    const sent = await anne.c.from("requests").insert({
      project_id: project.id,
      kind: "message",
      payload: { text: "Réponds exactement « essai reçu », sans utiliser aucun outil.", fresh: true, id: local, title: "Essai d'Anne" },
    });
    check("Anne ouvre une conversation", !sent.error, sent.error?.message);
    const conv = await until(async () => {
      const r = await anne.c.from("conversations").select("id,title,state,last_reply,transcript").eq("project_id", project.id).eq("local_id", local);
      return r.data?.[0] ?? null;
    }, 60_000);
    check("le poste l'ouvre et la publie", conv?.title === "Essai d'Anne", JSON.stringify(conv));
    const ended = await until(async () => {
      const r = await anne.c.from("conversations").select("state,last_reply,transcript").eq("id", conv.id).single();
      return r.data?.state === "ready" && r.data?.last_reply ? r.data : null;
    }, 240_000, 1500);
    check("l'agent tourne et répond", !!ended && /essai re[çc]u/i.test(ended.last_reply), JSON.stringify(ended)?.slice(0, 400));
    const first = (ended?.transcript ?? []).find((i) => i.k === "user");
    check("le message est signé Anne dans le fil", first?.by === "Anne-Catherine", JSON.stringify(first));
    const logs = join(PROJECT, ".better-vibes", "logs");
    const kept = existsSync(logs) ? readdirSync(logs).filter((n) => n.startsWith("transcript-")) : [];
    const body = kept.map((n) => readFileSync(join(logs, n), "utf8")).join("\n");
    check("le fil est gardé sur le disque, sans qu'aucune fenêtre l'ait ouvert", body.includes("Anne-Catherine") && /essai re[çc]u/i.test(body), `${kept.length} fichier(s)`);
  }

  // ── Après un long silence : une fenêtre cachée voit ses minuteries bridées.
  if (IDLE_S > 0) {
    const written = async () => (await carl.c.from("projects").select("updated_at").eq("id", project.id).single()).data?.updated_at;
    // Le temps qu'une publication complète soit passée : c'est elle qui vaut « déjà dit ».
    await sleep(65_000);
    const before = await written();
    console.log(`… ${IDLE_S} s de silence`);
    await sleep(IDLE_S * 1000);
    // Rien n'a changé sur le poste : le battement s'arrête à la présence, et
    // ne réécrit pas ses projets chaque minute (`sameSay`, `remote.ts`).
    if (IDLE_S >= 120 && IDLE_S < 500) check("pendant le silence, le poste ne réécrit pas son projet", !!before && (await written()) === before, `${before} → ${await written()}`);
    const beat = await carl.c.from("machines").select("last_seen").eq("id", machine.id).single();
    const age = Date.now() - Date.parse(beat.data.last_seen);
    check(`après le silence, le poste bat toujours (vu il y a ${Math.round(age / 1000)} s)`, age < 150_000);
    const t0 = Date.now();
    await anne.c.from("requests").insert({ project_id: project.id, kind: "note", payload: { text: `après le silence ${run}` } });
    const ok = await until(() => readFileSync(notesFile, "utf8").includes(`après le silence ${run}`), 60_000);
    const ms = Date.now() - t0;
    check(`et prend encore une demande (${ms} ms)`, !!ok && ms < 15_000);
    // Les notes changées repartent vers la base, même en battement allégé.
    const told = await until(async () => {
      const r = await carl.c.from("projects").select("notes").eq("id", project.id).single();
      return r.data?.notes?.includes(`après le silence ${run}`);
    }, 150_000, 2000);
    check("et les notes changées sont republiées", !!told);
  }

  // ── Révoquée.
  {
    const rv = await carl.c.rpc("revoke_machine", { account: acct.data[0].user_id });
    check("l'admin révoque la machine", !rv.error, rv.error?.message);
    await sleep(3000);
    const gone = await carl.c.from("machines").select("id").eq("org_id", ORG);
    check("elle disparaît, et ne se réannonce pas", (gone.data ?? []).length === 0);
  }
} catch (e) {
  check("l'essai est allé au bout", false, e instanceof Error ? e.message : String(e));
} finally {
  stop();
  await sleep(500);
  for (const who of [carl, anne]) await admin.auth.admin.deleteUser(who.id);
  rmSync(PROJECT, { recursive: true, force: true });
}

console.log(bad ? `\n${bad} échec(s)` : "\ntout passe");
process.exit(bad ? 1 : 0);
