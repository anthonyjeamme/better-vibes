// Deux projets ouverts ensemble, et les profils temporaires qu'un agent prépare.
//
//   PW=<chemin de playwright-core> node scripts/e2e/profile.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). `BV_DESK=<guid d'un autre bureau
// virtuel>` essaie en plus que rien n'emmène l'humain d'un bureau à l'autre : on
// ne crée pas ce bureau à sa place. Mêmes règles que `identity.e2e.cjs`.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execFileSync, execSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve(process.env.BV_SHOTS || "mobile/scratch/shots");
const APP = process.env.BV_E2E_ID || "dev.bettervibes.e2e";
const CONFIG = path.join(process.env.APPDATA, APP);
const LOCAL = path.join(process.env.LOCALAPPDATA, APP);
const ONE = "projetun";
const TWO = "projetdeux";
const LOGIN = "agent@exemple.test";
const PASS = "Pr0fil-très-long?";
// La connexion est sur un autre site que la page, comme chez beaucoup de projets.
const PORT = 4460;
const AT = `http://localhost:${PORT}`;
const DESK = process.env.BV_DESK || "";
const URL_FILE = path.join(os.tmpdir(), `bv-mcp-${process.pid}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + String(d).slice(0, 900)}`);
};
async function until(fn, ms = 15_000, step = 200) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}
const ps = (script) => execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function sweep() {
  try {
    ps(`Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force`);
  } catch {}
}
const currentDesk = () => ps("[string][guid][byte[]](Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VirtualDesktops').CurrentVirtualDesktop");
/** La fenêtre qui a la main : dit qui a changé de bureau, quand il change. */
const front = () => ps(`Add-Type @'
using System; using System.Runtime.InteropServices;
public class F { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); }
'@
$p = 0; [void][F]::GetWindowThreadProcessId([F]::GetForegroundWindow(), [ref]$p); (Get-Process -Id $p).Path`);
/** Le bureau de chaque aperçu de l'essai, par titre. */
const previewDesks = () => ps(`Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
[ComImport, Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IV { [PreserveSig] int On(IntPtr h, out int on); [PreserveSig] int Id(IntPtr h, out Guid g); }
public class W { public delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
public static string Go(uint[] pids) { var o = ""; var m = (IV)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a")));
EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var s = new StringBuilder(200); GetWindowText(h, s, 200);
if (Array.IndexOf(pids, p) >= 0 && IsWindowVisible(h) && s.ToString().EndsWith("preview")) { Guid g; m.Id(h, out g); o += g + ";"; } return true; }, IntPtr.Zero); return o; } }
'@
[W]::Go([uint32[]]@(Get-Process better-vibes | Where-Object { $_.Path -eq '${EXE}' } | ForEach-Object Id))`);
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWebview.label).catch(() => "?");
const invoke = (p, cmd, args = {}) => p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
async function attach(dir, ms = 30_000) {
  const file = path.join(dir, "EBWebView", "DevToolsActivePort");
  return until(async () => chromium.connectOverCDP(`http://127.0.0.1:${fs.readFileSync(file, "utf8").split("\n")[0].trim()}`), ms, 400);
}
const pagesOf = (b) => b.contexts().flatMap((c) => c.pages());

// ── Le site : une connexion, puis un choix que seule la session retient.
const sessions = new Map();
const tries = [];
const site = http.createServer(async (q, r) => {
  const url = new URL(q.url, AT);
  const html = (body) => (r.writeHead(200, { "content-type": "text/html; charset=utf-8" }), r.end(`<!doctype html><title>${url.pathname}</title>${body}`));
  const go = (to, more = {}) => (r.writeHead(303, { location: to, ...more }), r.end());
  const me = sessions.get(/sid=(\w+)/.exec(q.headers.cookie ?? "")?.[1]);
  const p = url.pathname;
  if (p.startsWith("/libre")) return html(`<h1>${p}</h1>`);
  if (p === "/login" && q.method === "POST") {
    let b = "";
    for await (const c of q) b += c;
    const f = new URLSearchParams(b);
    const ok = f.get("email") === LOGIN && f.get("password") === PASS;
    tries.push(ok ? "ok" : "non");
    if (!ok) return go("/login");
    const id = Math.random().toString(36).slice(2);
    sessions.set(id, { espace: "" });
    // Un cookie de session, sans date : le navigateur l'oublie en se fermant.
    return go("/espaces", { "set-cookie": `sid=${id}; Path=/; HttpOnly; SameSite=Lax` });
  }
  if (p === "/login")
    return html(`<h1>Connexion</h1><form method=post action=/login><label>E-mail <input name=email type=email autocomplete=username></label>
<label>Mot de passe <input name=password type=password autocomplete=current-password></label><button type=submit>Se connecter</button></form>`);
  if (!me) return go("/login");
  if (p === "/choisir") return (me.espace = url.searchParams.get("e")), go("/accueil");
  if (p === "/espaces" || !me.espace) return html(`<h1>Quel espace ?</h1><a href="/choisir?e=Nord">Nord</a> <a href="/choisir?e=Sud">Sud</a>`);
  html(`<h1>Accueil</h1><p id=espace>${me.espace}</p><p id=reglage></p><button onclick="localStorage.vue='compacte';dire()">Vue compacte</button><script>const dire=()=>reglage.textContent=localStorage.vue??"aucune";dire()</script>`);
});
const block = (o) => "```tester\n" + JSON.stringify(o) + "\n```\n";

(async () => {
  sweep();
  await sleep(1000);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  await new Promise((r) => site.listen(PORT, "localhost", r));
  const ROOT = path.join(os.tmpdir(), `bv-profile-${Date.now().toString(36)}`);
  const at = (id) => path.join(ROOT, id);
  const put = (p, v) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, JSON.stringify(v)));
  const CONV = "cprofil";
  for (const id of [ONE, TWO]) {
    put(path.join(at(id), ".claude/settings.local.json"), { permissions: { defaultMode: "default", allow: ["mcp__better-vibes"] } });
    execSync("git init -q -b master", { cwd: at(id) });
  }
  put(path.join(at(ONE), ".better-vibes/conversations.json"), [{ id: CONV, title: "Essai", pane: CONV, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }]);
  // L'identifiant du profil n'existe qu'une fois créé : le bloc est réécrit plus bas.
  const thread = path.join(at(ONE), `.better-vibes/logs/transcript-${CONV}.json`);
  const talk = (profile) =>
    put(thread, [
      { kind: "user", text: "Montre-moi." },
      {
        kind: "agent",
        text:
          "Voilà.\n" +
          block({ title: "Préparée", url: `${AT}/accueil`, profile }) +
          block({ title: "Effacée", url: `${AT}/accueil`, profile: "0000000000000000" }) +
          block({ title: "Sans rien", url: `${AT}/accueil` }) +
          block({ title: "Par compte", url: `${AT}/accueil`, account: "Compte essai" }),
      },
    ]);
  talk("0000000000000001");
  const now = Date.now();
  put(path.join(CONFIG, "projects.json"), {
    projects: [ONE, TWO].map((id, n) => ({ id, path: at(id), name: n ? "Deux" : "Un", status: "active", createdAt: now, lastOpenedAt: now - n, accent: 3 + n, group: "" })),
  });
  put(path.join(CONFIG, "prefs.json"), { personName: "Essai", personProfile: "dev", locale: "fr" });

  let page;
  try {
    const start = () =>
      spawn(EXE, [], {
        stdio: "ignore",
        env: { ...process.env, BV_DESK: "", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0", BV_SERVICE_DEBUG_PORT: "0", BV_MCP_URL_FILE: URL_FILE },
      });
    const enter = async () => {
      const app = await attach(LOCAL);
      if (!app) throw new Error("l'application ne s'ouvre pas");
      page = await until(async () => {
        for (const p of pagesOf(app)) if ((await labelOf(p)).startsWith("launcher")) return p;
      });
      await invoke(page, "open_project", { id: ONE, currentLabel: "launcher" });
      await page.evaluate((id) => {
        history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
        location.reload();
      }, ONE);
      return app;
    };
    start();
    let app = await enter();
    const card = (title) => page.locator("[class*=TestButton]", { has: page.locator("b", { hasText: title }) }).first();
    const show = async () => {
      if (await until(async () => (await card("Préparée").count()) > 0, 12_000)) return;
      await page.getByText("Essai", { exact: true }).first().click();
      await until(async () => (await card("Préparée").count()) > 0);
    };
    await show();

    // ── Deux projets, deux navigateurs.
    const open = (projectId, p) => invoke(page, "open_preview", { url: `${AT}${p}`, title: projectId, projectId });
    const chromeOf = (id) =>
      until(async () => {
        for (const p of pagesOf(app)) if ((await labelOf(p)) === `preview-${id}-chrome`) return p;
      });
    await open(ONE, "/libre-un");
    await open(TWO, "/libre-deux");
    const [c1, c2] = [await chromeOf(ONE), await chromeOf(TWO)];
    const drawn = (c) => c.locator("[class*=TabStrip]").innerText();
    const bar = (c) => c.locator("input[class*=url]").inputValue();
    const own = async (n) =>
      check(
        `${n} : chaque navigateur ne montre que son projet`,
        !!(await until(async () => /libre-un/.test(await drawn(c1)) && /libre-deux/.test(await drawn(c2)), 6000)) &&
          !/deux/.test((await drawn(c1)) + (await bar(c1))) && !/-un/.test((await drawn(c2)) + (await bar(c2))),
        `${await drawn(c1)} | ${await bar(c1)} || ${await drawn(c2)} | ${await bar(c2)}`
      );
    await sleep(1500);
    await own("à l'ouverture");
    await open(TWO, "/libre-deux-bis");
    await sleep(1500);
    await own("un onglet de plus dans l'autre");
    const tabs2 = await invoke(c2, "preview_tabs", { label: `preview-${TWO}` });
    await invoke(c2, "preview_tab_select", { label: `preview-${TWO}`, id: tabs2[0].id });
    await sleep(700);
    await own("changer d'onglet dans l'autre");
    await invoke(c2, "preview_tab_close", { label: `preview-${TWO}`, id: tabs2[1].id });
    await sleep(700);
    await own("en fermer un dans l'autre");
    await c1.locator("input[class*=url]").evaluate((e) => e.blur());
    await invoke(c2, "preview_do", { label: `preview-${TWO}`, what: "address" });
    await sleep(500);
    const focused = (c) => c.evaluate(() => document.activeElement?.className ?? "");
    check("Ctrl+L dans l'un ne prend pas la barre de l'autre", /url/.test(await focused(c2)) && !/url/.test(await focused(c1)), `${await focused(c1)} | ${await focused(c2)}`);

    // ── Un agent prépare un profil.
    const vault = await invoke(page, "vault_save", { projectId: ONE, entry: { id: "", name: "Compte essai", url: `${AT}/`, note: "" }, login: LOGIN, password: PASS });
    check("le compte est à l'adresse du site, pas de sa connexion", vault[0].url === `${AT}/`);
    await page.locator('[contenteditable="true"]').first().click();
    await page.keyboard.type("Réponds seulement « reçu », sans utiliser aucun outil.");
    await page.keyboard.press("Enter");
    const mcp = await until(() => fs.readFileSync(URL_FILE, "utf8"), 90_000, 500);
    if (!mcp) throw new Error("pas d'outils");
    const heard = [];
    const tool = async (name, args = {}) => {
      const r = await (await fetch(mcp, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json();
      const text = r.error?.message ?? (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      heard.push(text);
      return { text, bad: !!r.error || !!r.result?.isError };
    };
    let r = await tool("browser_profile", { name: "Accueil, Sud" });
    const id = /Identifiant : ([0-9a-f]{16})/.exec(r.text)?.[1];
    check("un agent crée un profil et reçoit son identifiant", !r.bad && !!id, r.text);
    r = await tool("browser_open", { url: `${AT}/accueil` });
    check("il est vide : la page réclame la connexion", /Profil temporaire : Accueil, Sud/.test(r.text) && /Mot de passe/.test(r.text), r.text);
    r = await tool("browser_login", { account: "Compte essai" });
    check("il s'y connecte avec le coffre", !r.bad && /Quel espace/.test(r.text), r.text);
    await tool("browser_act", { action: "click", target: "Sud" });
    await tool("browser_act", { action: "click", target: "Vue compacte" });
    r = await tool("browser_open", { url: `${AT}/accueil` });
    check("et y fait ses choix", /Sud/.test(r.text) && /compacte/.test(r.text), r.text);
    const listed = await invoke(page, "identity_list", { projectId: ONE });
    check("Better Vibes garde le profil et son identifiant", listed.some((i) => i.id === id && i.temp), JSON.stringify(listed));
    const DIR = path.join(LOCAL, "browser", `${ONE}-${id}`);

    // ── Tout se ferme : c'est là qu'un cookie de session se perdait.
    await invoke(page, "browser_close_agents").catch(() => {});
    const idle = () => ps(`@(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like '*${ONE}-${id}*' }).Count`);
    check("le navigateur du profil s'éteint", !!(await until(() => idle() === "0", 30_000, 1000)));
    talk(id);
    sweep();
    await sleep(1500);
    if (DESK) process.env.BV_DESK = "";
    start();
    app = await enter();
    await show();

    // ── Le lien.
    const n = tries.length;
    const press = (title) => card(title).getByRole("button").first().click();
    const tabIn = (web, part) => until(async () => pagesOf(web).find((p) => p.url().includes(part)));
    await press("Préparée");
    const web = await attach(DIR);
    const got = web && (await tabIn(web, "/accueil"));
    check("le lien rouvre le profil préparé : connecté, bon espace", !!got && (await got.locator("#espace").innerText().catch(() => "")) === "Sud", web && pagesOf(web).map((p) => p.url()).join());
    check("et ses réglages", !!got && (await got.locator("#reglage").innerText().catch(() => "")) === "compacte");
    check("sans rien retaper", tries.length === n);
    const chrome = await chromeOf(ONE);
    await sleep(800);
    for (const mode of ["dark", "light"]) {
      await chrome.evaluate((m) => (document.documentElement.dataset.theme = m), mode);
      await sleep(400);
      await chrome.screenshot({ path: path.join(SHOTS, `profile-1-onglet-${mode}.png`) });
    }
    check("l'onglet dit le nom du profil", /Accueil, Sud/.test(await chrome.locator("body").innerText()));
    const home = await attach(path.join(LOCAL, "browser", ONE), 3000);
    const mineCookies = home ? (await home.contexts()[0].cookies(AT)).length : 0;
    check("la session de l'humain n'a rien reçu", mineCookies === 0);

    await press("Effacée");
    check("un profil effacé se dit, avec de quoi le refaire", !!(await until(async () => /a été effacé/.test(await card("Effacée").innerText()) && /préparer la page/.test(await card("Effacée").innerText()))), await card("Effacée").innerText());
    await press("Sans rien");
    check("un lien sans préparation qui tombe sur une connexion se dit", !!(await until(async () => /demande de se connecter/.test(await card("Sans rien").innerText()), 25_000)), await card("Sans rien").innerText());
    await page.screenshot({ path: path.join(SHOTS, "profile-2-liens.png") });
    await press("Par compte");
    const byAccount = await until(async () => (await invoke(page, "identity_list", { projectId: ONE })).find((i) => i.temp && i.account));
    check("un compte seul s'ouvre dans un profil à lui, pas dans celui par défaut", !!byAccount && !!(await until(() => tries.length === n + 1)), JSON.stringify(byAccount));
    // La session se ferme côté site : l'adresse du compte n'est pas celle de sa connexion.
    await until(async () => !(await card("Par compte").locator("[class*=spin]").count()), 25_000);
    const accountWeb = await attach(path.join(LOCAL, "browser", `${ONE}-${byAccount.id}`));
    const accountTab = pagesOf(accountWeb).find((p) => p.url().startsWith(AT));
    // Une session rouverte à l'instant ne l'est pas deux fois (`revived`, 60 s).
    await sleep(61_000);
    const before = tries.length;
    for (const k of [...sessions.keys()].slice(-1)) sessions.delete(k);
    await accountTab.goto(`${AT}/accueil`).catch(() => {});
    check("compte à l'adresse racine : la session se rouvre depuis /login", !!(await until(() => tries.length === before + 1, 20_000)), accountTab.url());

    // ── Rien ne reste d'un profil supprimé.
    await invoke(page, "identity_delete", { projectId: ONE, id });
    check("supprimé, son dossier et sa date disparaissent", !!(await until(() => !fs.existsSync(DIR) && !fs.existsSync(`${DIR}.used`), 40_000)));

    const kept = ["identities.json", "preview-tabs.json"].map((f) => { try { return fs.readFileSync(path.join(CONFIG, f), "utf8"); } catch { return ""; } }).join();
    check("ni mot de passe ni cookie, dans les réglages ou chez l'agent", ![PASS, ...sessions.keys()].some((s) => (kept + heard.join()).includes(s)));

    // ── Les bureaux virtuels.
    if (DESK) {
      sweep();
      await sleep(1500);
      const desk = currentDesk();
      spawn(EXE, [], { stdio: "ignore", env: { ...process.env, BV_DESK: DESK, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0", BV_SERVICE_DEBUG_PORT: "0" } });
      app = await enter();
      await sleep(2000);
      await open(TWO, "/libre-deux");
      await sleep(2500);
      check("un aperçu neuf naît sur le bureau de son projet", previewDesks() === `${DESK};`, previewDesks());
      check("sans y emmener l'humain", currentDesk() === desk);
      const prior = currentDesk();
      await open(TWO, "/libre-deux-ter");
      const c = await chromeOf(TWO);
      const all = await until(async () => { const t = await invoke(c, "preview_tabs", { label: `preview-${TWO}` }); return t.some((x) => x.url.includes("ter") && !x.loading) && t; });
      await sleep(1500);
      check("déjà ouvert ailleurs, il reçoit l'onglet", !!all && previewDesks() === `${DESK};`, previewDesks());
      check("et l'humain reste où il est", currentDesk() === desk, `avant l'onglet : ${prior === desk ? "ici" : "déjà parti"}, au premier plan : ${front()}`);
    } else console.log("--   bureaux virtuels non essayés (BV_DESK)");
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "profile-echec.png") }).catch(() => {});
  } finally {
    for (const e of await invoke(page, "vault_list", { projectId: ONE }).catch(() => [])) await invoke(page, "vault_delete", { projectId: ONE, id: e.id }).catch(() => {});
    check("le compte d'essai quitte le magasin de Windows", !execSync("cmdkey /list", { encoding: "latin1" }).includes(`${ONE}/vault:`));
    sweep();
    site.close();
    await sleep(1000);
    fs.rmSync(URL_FILE, { force: true });
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
