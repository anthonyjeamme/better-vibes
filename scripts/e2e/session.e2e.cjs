// La session du compte, tenue par le service et copiée aux fenêtres.
//
//   PW=<chemin de playwright-core> node scripts/e2e/session.e2e.cjs
//
// À lancer avec `jwt_expiry = 150` dans supabase/config.toml (puis `supabase
// stop && supabase start`) : le jeton d'accès expire alors pendant l'essai, et
// on voit si le renouvellement — fait par le service seul — arrive aux
// fenêtres sans que personne soit déconnecté. Puis la reprise : un service qui
// n'a plus de session l'obtient de celle qu'une fenêtre gardait d'avant.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execSync } = require("child_process");
const fs = require("fs"); const path = require("path"); const os = require("os");
const { createClient } = require("@supabase/supabase-js");
const env = Object.fromEntries(execSync("supabase status -o env", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)="(.*)"$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const URL = env.API_URL, ANON = env.ANON_KEY;
const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const CONFIG = path.join(process.env.APPDATA, "dev.bettervibes.e2e");
const LOCAL = path.join(process.env.LOCALAPPDATA, "dev.bettervibes.e2e");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0; const check = (n, ok, d = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + String(d).slice(0, 300)}`); };
const sweep = () => { const all = () => { try { execSync(`powershell -NoProfile -Command "Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*better-vibes-droits*' } | Stop-Process -Force"`, { stdio: "ignore" }); } catch {} }; all(); execSync("powershell -NoProfile -Command Start-Sleep -Milliseconds 1500", { stdio: "ignore" }); all(); };
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
async function home(port) { for (let i = 0; i < 25; i++) { const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null); if (b) for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)) === "launcher") return p; await sleep(1000); } return null; }
const launch = (port) => spawn(EXE, [], { stdio: "ignore", env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, BV_SERVICE_DEBUG_PORT: "9360" } });

(async () => {
  const admin = createClient(URL, env.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const run = Date.now().toString(36);
  const email = `tony-${run}@e2e.test`, password = `pw-${run}`;
  const u = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  const c = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: true } });
  await c.auth.signInWithPassword({ email, password });
  await c.from("profiles").upsert({ id: u.data.user.id, email, name: "Tony" });
  await c.rpc("create_org", { org_name: "Le Coq" });
  const PROJECT = path.join(os.tmpdir(), `bv-sess-${run}`); fs.mkdirSync(PROJECT, { recursive: true });
  sweep(); await sleep(2000);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.writeFileSync(path.join(CONFIG, "projects.json"), JSON.stringify({ projects: [{ id: "p-site", path: PROJECT, name: "Site", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] }));
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Tony", personProfile: "dev", serviceBackground: "on", remoteUrl: URL, remoteKey: ANON, remoteProjects: JSON.stringify(["p-site"]) }));
  const seen = async () => { const r = await c.from("machines").select("id,last_seen"); return r.data?.[0] ?? null; };
  const fresh = async (ms) => { const m = await seen(); return !!m && Date.now() - Date.parse(m.last_seen) < ms; };
  try {
    launch(9371);
    let h = await home(9371);
    await h.getByText("Se connecter").first().click(); await sleep(400);
    await h.locator("input[type=email]").first().fill(email); await h.locator("input[type=password]").fill(password);
    await h.locator("input[type=password]").press("Enter");
    let m = null; for (let i = 0; i < 40 && !m; i++) { await sleep(500); m = await seen(); }
    check("connecté dans une fenêtre : le service s'annonce", !!m);

    console.log("… 215 s : le jeton d'accès (150 s) expire entre-temps");
    await sleep(process.argv.includes("--quick") ? 5_000 : 215_000);
    check("le service a renouvelé seul : il s'annonce toujours", await fresh(100_000));
    const who = await h.evaluate(() => document.body.innerText.includes("Tony"));
    check("la fenêtre est toujours connectée", who);
    // Une écriture depuis la fenêtre, avec le jeton qu'elle a reçu.
    await h.getByText("Tony").first().click(); await sleep(2500);
    const before = (await c.from("project_shares").select("project_id")).data?.length ?? 0;
    await h.locator("select").first().selectOption("2"); await sleep(2500);
    const after = (await c.from("project_shares").select("project_id")).data?.length ?? 0;
    check("et son jeton, reçu du service, est encore bon pour écrire", after === before + 1, `${before} → ${after}`);
    // Rouvrir une fenêtre des minutes plus tard : elle redemande, rien ne casse.
    sweep(); await sleep(1500);
    console.log("… 170 s, tout fermé");
    await sleep(process.argv.includes("--quick") ? 3_000 : 170_000);
    launch(9372);
    h = await home(9372);
    await sleep(8000);
    check("rouverte plus tard : la fenêtre retrouve la connexion sans rien taper", h ? await h.evaluate(() => document.body.innerText.includes("Tony") && !document.body.innerText.includes("Se connecter")) : false);
    check("et le service s'annonce à nouveau", await fresh(60_000));
    const stillIn = await c.auth.getUser();
    check("personne n'a été déconnecté par le serveur", !stillIn.error);

    // La reprise d'une installation d'avant : la session est dans la mémoire
    // des fenêtres, le service n'en a pas.
    const stored = await h.evaluate(([url, key]) => {
      const sb = window.__TAURI_INTERNALS__; void sb;
      return fetch(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: key, "content-type": "application/json" }, body: JSON.stringify({ email: window.__e, password: window.__p }) }).then((r) => r.status).catch((e) => String(e));
    }, [URL, ANON]).catch(() => null);
    void stored;
    sweep(); await sleep(2000);
    fs.rmSync(path.join(LOCAL, "service-webview"), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    // Ce qu'une version d'avant laissait dans la mémoire des fenêtres.
    const old = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
    const s = await old.auth.signInWithPassword({ email, password });
    launch(9373);
    h = await home(9373);
    await sleep(3000);
    await h.evaluate(([url, session]) => { localStorage.setItem(`better-vibes.remote:${url}`, JSON.stringify(session)); location.reload(); }, [URL, s.data.session]);
    const t0 = Date.now();
    let back = false; for (let i = 0; i < 60 && !back; i++) { await sleep(1000); const mm = await seen(); back = !!mm && Date.parse(mm.last_seen) > t0; }
    check("un service sans session adopte celle qu'une fenêtre gardait d'avant", back);
    await sleep(2000);
    h = await home(9373);
    check("et la fenêtre l'a effacée de sa mémoire", h ? (await h.evaluate((url) => localStorage.getItem(`better-vibes.remote:${url}`), URL)) === null : false);
  } catch (e) { check("allé au bout", false, e instanceof Error ? e.message : String(e)); }
  sweep(); await admin.auth.admin.deleteUser(u.data.user.id); fs.rmSync(PROJECT, { recursive: true, force: true });
  console.log(bad ? `\n${bad} échec(s)` : "\ntout passe"); process.exit(bad ? 1 : 0);
})();
