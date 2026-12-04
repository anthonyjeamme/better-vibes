// Le bureau connecté : « Ton compte » — ouvertures aux organisations, rôles. PW=<chemin de playwright-core> node scripts/e2e/account.e2e.cjs, après le build d essai (voir desktop.e2e.mjs).
const { chromium } = require(process.env.PW);
const { spawn, execSync } = require("child_process");
const fs = require("fs"); const path = require("path"); const os = require("os");
const { createClient } = require("@supabase/supabase-js");
const env = Object.fromEntries(execSync("supabase status -o env", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/).map(l => l.match(/^([A-Z0-9_]+)="(.*)"$/)).filter(Boolean).map(m => [m[1], m[2]]));
const URL = env.API_URL, ANON = env.ANON_KEY;
const EXE = path.resolve("src-tauri/target/debug/better-vibes.exe"); const SHOTS = path.resolve("mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, "dev.bettervibes.e2e");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let bad = 0; const check = (n, ok, d = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + d}`); };
(async () => {
  const admin = createClient(URL, env.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const run = Date.now().toString(36);
  const mk = async (n, d) => { const email = `${n}-${run}@e2e.test`, password = `pw-${run}`; const u = await admin.auth.admin.createUser({ email, password, email_confirm: true }); const c = createClient(URL, ANON, { auth: { persistSession: false } }); await c.auth.signInWithPassword({ email, password }); await c.from("profiles").upsert({ id: u.data.user.id, email, name: d }); return { c, id: u.data.user.id, email, password }; };
  const tony = await mk("tony", "Tony"), anne = await mk("anne", "Anne-Catherine");
  const ORG = (await tony.c.rpc("create_org", { org_name: "Le Coq" })).data;
  await tony.c.from("org_members").insert({ org_id: ORG, email: anne.email }); await anne.c.rpc("claim_invites");
  const PROJECT = path.join(os.tmpdir(), `bv-ui-${run}`); fs.mkdirSync(PROJECT, { recursive: true });
  fs.rmSync(CONFIG, { recursive: true, force: true }); fs.rmSync(path.join(process.env.LOCALAPPDATA, "dev.bettervibes.e2e"), { recursive: true, force: true }); fs.mkdirSync(CONFIG, { recursive: true });
  fs.writeFileSync(path.join(CONFIG, "projects.json"), JSON.stringify({ projects: [{ id: "p-site", path: PROJECT, name: "Site", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] }));
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Tony", personProfile: "dev", remoteUrl: URL, remoteKey: ANON, remoteProjects: JSON.stringify(["p-site"]) }));
  const app = spawn(EXE, [], { stdio: "ignore", env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9351" } });
  const kill = () => { try { execSync(`taskkill /PID ${app.pid} /T /F`, { stdio: "ignore" }); } catch {} };
  try {
    await sleep(7000);
    const b = await chromium.connectOverCDP("http://127.0.0.1:9351");
    let home; for (const p of b.contexts().flatMap(c => c.pages())) if ((await p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label)) === "launcher") home = p;
    await home.getByText("Se connecter").first().click(); await sleep(400);
    await home.locator('input[type=email]').first().fill(tony.email); await home.locator('input[type=password]').fill(tony.password);
    await home.locator('input[type=password]').press('Enter');
    await sleep(9000); // connexion, annonce du poste, publication du projet
    const row = await tony.c.from("projects").select("id,name").eq("name", "Site");
    check("connecté, le poste publie son projet", row.data?.length === 1);
    await home.getByText("Tony").first().click(); await sleep(2500);
    const body = await home.locator("body").innerText();
    check("l'écran montre « Ouvert aux organisations »", body.includes("Ouvert aux organisations"), body.slice(0, 300));
    check("et propose de nommer un admin", body.includes("Nommer admin"));
    check("et « Rester joignable sans fenêtre »", body.includes("Rester joignable sans fenêtre"));
    await home.screenshot({ path: path.join(SHOTS, "desktop-account-signed.png"), fullPage: true });
    // Ouvrir Site à l'organisation, en écriture.
    const sel = home.locator("select").first(); await sel.selectOption("2"); await sleep(1500);
    let s = await tony.c.from("project_shares").select("max_level,allow_commands").eq("project_id", row.data[0].id);
    check("choisir « Écrire » ouvre le projet dans la base", s.data?.[0]?.max_level === 2 && s.data?.[0]?.allow_commands === false, JSON.stringify(s.data));
    console.log("cases:", JSON.stringify(await home.evaluate(() => [...document.querySelectorAll('input[type=checkbox]')].map(i => ({ t: i.parentElement.innerText.trim().slice(0, 30), d: i.disabled, c: i.checked })))));
    await home.evaluate(() => { const i = [...document.querySelectorAll('input[type=checkbox]')].find(i => i.parentElement.innerText.trim() === "commandes"); i.click(); }); await sleep(2500);
    s = await tony.c.from("project_shares").select("max_level,allow_commands").eq("project_id", row.data[0].id);
    check("cocher « commandes » les permet", s.data?.[0]?.allow_commands === true);
    await home.locator("select").first().selectOption("0"); await sleep(1500);
    s = await tony.c.from("project_shares").select("max_level").eq("project_id", row.data[0].id);
    check("« Fermé » referme", (s.data ?? []).length === 0);
    await home.getByText("Nommer admin").first().click(); await sleep(1500);
    const m = await tony.c.from("org_members").select("role").eq("email", anne.email);
    check("« Nommer admin » promeut", m.data?.[0]?.role === "admin");
    await home.screenshot({ path: path.join(SHOTS, "desktop-account-signed-2.png"), fullPage: true });
    await b.close();
  } catch (e) { check("allé au bout", false, String(e).slice(0,400)); try { const b2 = await chromium.connectOverCDP("http://127.0.0.1:9351"); for (const p of b2.contexts().flatMap(c => c.pages())) { const l = await p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label); if (l !== "service") { await p.screenshot({ path: path.join(SHOTS, "desktop-fail.png") }); console.log("page", l, (await p.locator("body").innerText()).slice(0, 300)); } } } catch (x) { console.log("no shot", String(x).slice(0,100)); } }
  kill(); for (const w of [tony, anne]) await admin.auth.admin.deleteUser(w.id); fs.rmSync(PROJECT, { recursive: true, force: true });
  console.log(bad ? `\n${bad} échec(s)` : "\ntout passe"); process.exit(bad ? 1 : 0);
})();
