// Les identités du navigateur, de bout en bout : un projet jetable, un petit
// site avec deux comptes, et des sessions que le site ferme quand on le demande.
//
//   PW=<chemin de playwright-core> node scripts/e2e/identity.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Mêmes règles que
// `browser.e2e.cjs` : port de débogage à 0 partout, un tour d'agent d'un mot
// pour obtenir l'adresse des outils.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execFileSync, execSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve(process.env.BV_SHOTS || "mobile/scratch/shots");
/** `BV_E2E_ID` : une construction à un autre nom, pour essayer pendant qu'un autre banc tourne. */
const APP = process.env.BV_E2E_ID || "dev.bettervibes.e2e";
const CONFIG = path.join(process.env.APPDATA, APP);
const LOCAL = path.join(process.env.LOCALAPPDATA, APP);
const PID = "identity-project";
const USERS = { "admin@exemple.test": "Adm1n &é-long!", "office@exemple.test": "0ffice-très-long?" };
const [ADMIN, OFFICE] = Object.keys(USERS);
const NOTE = "Compte de l'office : ne publie rien.";
const PORT = 4420;
const AT = `http://localhost:${PORT}`;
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
const ps = (script) => execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
/** Seulement l'exécutable de l'essai, par son chemin entier : jamais l'app installée. */
function sweep() {
  try {
    ps(`Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force`);
  } catch {}
}
/** La fenêtre de l'aperçu telle qu'on la voit, page comprise — et elle seule. */
function photo(file) {
  try {
    ps(`Add-Type -ReferencedAssemblies System.Drawing @'
using System; using System.Text; using System.Drawing; using System.Runtime.InteropServices;
public class W { delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
[DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr d, uint f);
[DllImport("user32.dll")] static extern bool SetProcessDPIAware();
struct R { public int l, t, r, b; }
public static void Go(uint[] pids, string file) { SetProcessDPIAware(); EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
 var s = new StringBuilder(200); GetWindowText(h, s, 200);
 if (Array.IndexOf(pids, p) >= 0 && s.ToString().EndsWith("preview")) { R r; GetWindowRect(h, out r);
  using (var b = new Bitmap(r.r - r.l, r.b - r.t)) { using (var g = Graphics.FromImage(b)) { var d = g.GetHdc(); PrintWindow(h, d, 2); g.ReleaseHdc(d); } b.Save(file); } return false; }
 return true; }, IntPtr.Zero); } }
'@
[W]::Go([uint32[]]@(Get-Process better-vibes | Where-Object { $_.Path -eq '${EXE}' } | ForEach-Object Id), '${file}')`);
  } catch (e) {
    console.log("pas de photo :", String(e).slice(0, 200));
  }
}
const URL_FILE = path.join(os.tmpdir(), `bv-mcp-${process.pid}`);
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWebview.label).catch(() => "?");
const invoke = (p, cmd, args = {}) => p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const refused = (p, cmd, args) => invoke(p, cmd, args).then(() => "", (e) => String(e?.message ?? e));
async function attach(dir, ms = 30_000) {
  const file = path.join(dir, "EBWebView", "DevToolsActivePort");
  return until(async () => chromium.connectOverCDP(`http://127.0.0.1:${fs.readFileSync(file, "utf8").split("\n")[0].trim()}`), ms, 400);
}
const pagesOf = (b) => b.contexts().flatMap((c) => c.pages());

// ── Le site : il vit dans ce banc, qui peut donc fermer une session.
const sessions = new Map();
const passwords = { ...USERS };
const tries = [];
const FORM = `<h1>Connexion</h1><form method=post action=/login><p><label>E-mail <input name=email type=email autocomplete=username></label></p>
<p><label>Mot de passe <input name=password type=password autocomplete=current-password></label></p><button type=submit>Se connecter</button></form>`;
const site = http.createServer(async (q, r) => {
  const html = (body, code = 200) => {
    r.writeHead(code, { "content-type": "text/html; charset=utf-8" });
    r.end(`<!doctype html><title>Démo</title><style>body{font:16px sans-serif;margin:30px}</style>${body}`);
  };
  const go = (to, more = {}) => (r.writeHead(303, { location: to, ...more }), r.end());
  const url = new URL(q.url, AT);
  const sid = /sid=(\w+)/.exec(q.headers.cookie ?? "")?.[1];
  const who = sessions.get(sid);
  if (url.pathname === "/public") return html(`<h1>Public</h1><p id=qui>${who ?? "personne"}</p>`);
  if (url.pathname === "/logout") return sessions.delete(sid), go("/login");
  if (url.pathname === "/login" && q.method === "POST") {
    let b = "";
    for await (const c of q) b += c;
    const f = new URLSearchParams(b);
    const ok = passwords[f.get("email")] === f.get("password");
    tries.push(`${f.get("email").split("@")[0]}:${ok ? "ok" : "non"}`);
    if (!ok) return html("<p>Refusé</p>" + FORM, 401);
    const id = Math.random().toString(36).slice(2);
    sessions.set(id, f.get("email"));
    return go("/", { "set-cookie": `sid=${id}; Path=/; HttpOnly` });
  }
  if (url.pathname === "/login") return who ? go("/") : html(FORM);
  if (!who) return go("/login");
  html(`<h1>Tableau de bord</h1><p id=qui>${who.split("@")[0]}</p><p id=ou>${url.pathname}</p>
<a href="/fiche" target=_blank>Voir la fiche</a> <a href="/suite">Suite</a> <a href="/logout">Se déconnecter</a>
<script>document.body.append(localStorage.trace ?? "sans trace"); localStorage.trace = "trace de ${who.split("@")[0]}";</script>`);
});
const block = (o) => "```tester\n" + JSON.stringify(o) + "\n```\n";

(async () => {
  sweep();
  await sleep(1000);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  await new Promise((r) => site.listen(PORT, "localhost", r));
  const PROJECT = path.join(os.tmpdir(), `bv-identity-${Date.now().toString(36)}`);
  const put = (p, text) => {
    fs.mkdirSync(path.dirname(path.join(PROJECT, p)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, p), typeof text === "string" ? text : JSON.stringify(text));
  };
  put(".claude/settings.local.json", { permissions: { defaultMode: "default", allow: ["mcp__better-vibes"] } });
  execSync("git init -q -b master", { cwd: PROJECT });
  const CONV = "cidentite";
  put(".better-vibes/conversations.json", [{ id: CONV, title: "Essai", pane: CONV, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }]);
  put(`.better-vibes/logs/transcript-${CONV}.json`, [
    { kind: "user", text: "Montre-moi." },
    { kind: "agent", text: "Voilà.\n" + block({ title: "Vu par l'office", url: `${AT}/essai`, identity: "Office" }) + block({ title: "Inconnue", url: `${AT}/essai`, identity: "Personne" }) },
  ]);
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({ projects: [{ id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] })
  );
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", locale: "fr" }));

  let page;
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0", BV_SERVICE_DEBUG_PORT: "0", BV_MCP_URL_FILE: URL_FILE },
    });
    const app = await attach(LOCAL);
    if (!app) throw new Error("l'application ne s'ouvre pas");
    page = await until(async () => {
      for (const p of pagesOf(app)) if ((await labelOf(p)).startsWith("launcher")) return p;
    });
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);
    const card = (title) => page.locator("[class*=TestButton]", { has: page.locator("b", { hasText: title }) }).first();
    if (!(await until(async () => (await card("Vu par l'office").count()) > 0, 15_000))) {
      await page.getByText("Essai", { exact: true }).first().click();
      await until(async () => (await card("Vu par l'office").count()) > 0);
    }
    // L'agent démarre pendant ce temps : il ne sert qu'à donner l'adresse des outils.
    await page.locator('[contenteditable="true"]').first().click();
    await page.keyboard.type("Réponds seulement « reçu », sans utiliser aucun outil.");
    await page.keyboard.press("Enter");

    const account = (name, login, note = "") =>
      invoke(page, "vault_save", { projectId: PID, entry: { id: "", name, url: `${AT}/login`, note }, login, password: USERS[login] });
    await account("Compte admin", ADMIN);
    const vault = await account("Compte office", OFFICE, NOTE);
    const officeEntry = vault.find((e) => e.name === "Compte office");
    const list = () => invoke(page, "identity_list", { projectId: PID });
    check("au départ : une seule identité, celle par défaut", (await list()).map((i) => i.id).join() === "");

    // ── Rien ne change sans identité : le dossier d'avant sert toujours.
    await invoke(page, "browser_test", { url: `${AT}/accueil`, title: "Essai", projectId: PID, account: "Compte admin" });
    const ROOT = path.join(LOCAL, "browser");
    const HOME = path.join(ROOT, PID.replace(/[^a-z0-9]/gi, ""));
    const adminWeb = await attach(HOME);
    const at = (web, part) => until(async () => pagesOf(web).find((p) => p.url().includes(part)));
    const says = (p, who) => until(async () => (await p.locator("#qui").innerText({ timeout: 1000 })) === who);
    const adminTab = await at(adminWeb, "/accueil");
    check("celle par défaut garde le dossier du projet, et se connecte", !!adminTab && !!(await says(adminTab, "admin")), fs.readdirSync(ROOT).join());
    const chrome = await until(async () => {
      for (const p of pagesOf(app)) if ((await labelOf(p)).endsWith("-chrome")) return p;
    });
    const win = (await labelOf(chrome)).replace(/-chrome$/, "");
    const tabs = () => invoke(chrome, "preview_tabs", { label: win });

    // ── Créer une identité depuis le navigateur, liée à un compte.
    const choose = (value) => chrome.locator("label[class*=identity] select").selectOption(value);
    await choose("create");
    await chrome.getByLabel("Nom", { exact: true }).fill("Office");
    await chrome.getByLabel("Compte qui la reconnecte").selectOption({ label: "Compte office" });
    await chrome.screenshot({ path: path.join(SHOTS, "identity-1-creer.png") });
    await chrome.getByRole("button", { name: "Créer", exact: true }).click();
    const office = await until(async () => (await list()).find((i) => i.name === "Office"));
    check("une identité se crée depuis le navigateur", office?.account === officeEntry.id, JSON.stringify(office));
    const OFFICE_DIR = `${HOME}-${office.id}`;
    const officeWeb = await attach(OFFICE_DIR);
    const officeTab = await at(officeWeb, "/accueil");
    check("la même page s'ouvre à côté, connectée seule avec son compte", !!officeTab && !!(await says(officeTab, "office")), tries.join());
    check("et ramenée où elle allait", officeTab?.url() === `${AT}/accueil`, officeTab?.url());
    await adminTab.reload();
    check("l'autre compte est toujours connecté, au même moment", !!(await says(adminTab, "admin")));
    check("le stockage non plus ne se mélange pas", /trace de admin/.test(await adminTab.locator("body").innerText()) && !/trace de admin/.test(await officeTab.locator("body").innerText()));
    check("une seule connexion par compte", tries.join() === "admin:ok,office:ok", tries.join());
    const marks = () => chrome.locator("[class*=TabStrip] [class*=mark]").allInnerTexts();
    check("chaque onglet porte le nom de son identité", !!(await until(async () => (await marks()).join() === "Par défaut,Office")), (await marks()).join());
    // Rangée pleine, pastilles comprises : le titre se lit, les boutons restent.
    {
      const label = (await labelOf(chrome)).replace(/-chrome$/, "");
      const all = () => invoke(chrome, "preview_tabs", { label });
      const kept = (await all()).map((t) => t.id);
      const back = kept[await invoke(chrome, "preview_active", { label })];
      for (let k = 1; k <= 10; k++) {
        await chrome.locator('header button[aria-label="Nouvel onglet"]').click();
        await until(async () => (await all()).length === kept.length + k);
      }
      await sleep(400);
      const seen = await chrome.evaluate(() => {
        const head = document.querySelector("header");
        const tabs = [...head.querySelector("[class*=TabStrip] [class*=list]").children];
        return {
          off: Math.round(innerWidth - head.lastElementChild.getBoundingClientRect().right),
          title: Math.min(...tabs.map((t) => Math.round(t.querySelector("[class*=pick]").getBoundingClientRect().width))),
          spill: tabs.filter((t) => t.scrollWidth > t.clientWidth + 1).length,
        };
      });
      await chrome.screenshot({ path: path.join(SHOTS, "identity-4-pleine.png") });
      check("rangée pleine : boutons à droite, titres lisibles à côté des pastilles", seen.off === 0 && seen.title >= 30 && seen.spill === 0, JSON.stringify(seen));
      for (const t of await all()) if (!kept.includes(t.id)) await invoke(chrome, "preview_tab_close", { label, id: t.id });
      await invoke(chrome, "preview_tab_select", { label, id: back });
      await until(async () => (await all()).length === kept.length);
    }
    await sleep(700);
    photo(path.join(SHOTS, "identity-2-cote-a-cote.png"));

    // ── Nouvel onglet, changer d'identité, lien, fermer et rouvrir.
    await officeTab.getByText("Voir la fiche").click();
    // Une page née d'un lien n'est vue que d'une connexion ouverte après elle.
    const fiche = await until(async () => at(await attach(OFFICE_DIR), "/fiche"), 8000);
    const ficheTab = await until(async () => (await tabs()).find((t) => t.url.endsWith("/fiche")));
    check("un lien ouvert depuis Office reste dans Office", !!fiche && !!(await says(fiche, "office")) && ficheTab?.identity === office.id, `${await fiche?.locator("body").innerText()} ${JSON.stringify(await tabs())}`);
    await choose(`switch:`);
    const moved = await at(adminWeb, "/fiche");
    check("un onglet passe dans une autre identité, à la même adresse", !!moved && !!(await says(moved, "admin")) && (await tabs()).length === 3, JSON.stringify(await tabs()));
    await choose(`new:${office.id}`);
    const fresh = await until(async () => (await tabs()).find((t) => t.home));
    check("un nouvel onglet dans l'identité choisie", fresh?.identity === office.id);
    await invoke(chrome, "preview_navigate", { label: win, url: `${AT}/public` });
    const pub = await at(officeWeb, "/public");
    check("et l'adresse saisie y arrive avec ses sessions", !!pub && !!(await says(pub, OFFICE)));
    await invoke(chrome, "preview_do", { label: win, what: "close" });
    await invoke(chrome, "preview_do", { label: win, what: "reopen" });
    check("fermé puis rouvert, il garde son identité", (await until(async () => (await tabs()).find((t) => t.url.includes("/public"))))?.identity === office.id);

    // ── La session expire.
    // Une identité neuve, connectée par un cookie : Better Vibes n'y a jamais rien
    // tapé, et n'a donc aucune raison d'attendre (`browser::FRESH`).
    const make = async (name) => (await invoke(page, "identity_save", { projectId: PID, identity: { id: "", name, accent: 4, account: officeEntry.id }, create: true })).find((i) => i.name === name);
    const second = await make("Second poste");
    await invoke(chrome, "preview_tab_open", { label: win, url: `${AT}/public`, projectId: PID, identity: second.id });
    const secondWeb = await attach(`${HOME}-${second.id}`);
    const secondTab = await at(secondWeb, "/public");
    sessions.set("poste2", OFFICE);
    await secondWeb.contexts()[0].addCookies([{ name: "sid", value: "poste2", url: AT }]);
    await secondTab.goto(`${AT}/avant`);
    check("une session ouverte y est", !!(await says(secondTab, "office")));
    const n = tries.length;
    sessions.delete("poste2");
    await invoke(chrome, "preview_navigate", { label: win, url: `${AT}/commandes` });
    const back = await at(secondWeb, "/commandes");
    check("session expirée : rouverte toute seule, sur la page voulue", !!back && !!(await says(back, "office")), `${tries.slice(n).join()} ${secondTab.url()}`);
    check("en le disant", !!(await until(async () => /Connecté automatiquement/.test(await chrome.locator("body").innerText()), 4000)));
    check("avec un seul essai", tries.slice(n).join() === "office:ok", tries.slice(n).join());
    await adminTab.getByText("Se déconnecter").click();
    await sleep(1500);
    check("sans compte lié, une déconnexion reste une déconnexion", adminTab.url().endsWith("/login"), adminTab.url());

    // ── Le bouton d'essai.
    await card("Vu par l'office").getByRole("button").click();
    const trial = await at(officeWeb, "/essai");
    check("le bouton d'essai ouvre dans l'identité demandée", !!trial && !!(await says(trial, "office")), await card("Vu par l'office").innerText());
    await card("Inconnue").getByRole("button").click();
    check("une identité inconnue se dit, avec celles qui existent", !!(await until(async () => /aucune identité « Personne ».*Office/s.test(await card("Inconnue").innerText()))), await card("Inconnue").innerText());

    // ── Les agents.
    const mcp = await until(() => fs.readFileSync(URL_FILE, "utf8"), 90_000, 500);
    if (!mcp) throw new Error("pas d'outils");
    const heard = [];
    const tool = async (name, args = {}) => {
      const r = await (await fetch(mcp, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json();
      const text = r.error?.message ?? (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      heard.push(text);
      return { text, bad: !!r.error || !!r.result?.isError };
    };
    let r = await tool("browser_open", { url: `${AT}/agent`, identity: "office" });
    check("un agent ouvre en tant qu'Office", !r.bad && /Identité : Office/.test(r.text) && /"office"/.test(r.text), r.text);
    check("avec la consigne de ce compte", r.text.includes(NOTE), r.text);
    r = await tool("browser_open", { url: `${AT}/agent`, identity: "Par défaut" });
    check("et dans celle par défaut : déconnectée, elle le reste", /Identité : Par défaut/.test(r.text) && /Mot de passe/.test(r.text), r.text);
    r = await tool("browser_login", { account: "Compte admin" });
    check("où il se connecte avec l'autre compte", !r.bad && /"admin"/.test(r.text), r.text);
    r = await tool("browser_read", { identity: "Office" });
    check("sa page d'Office l'attendait", /"office"/.test(r.text) && /\/agent/.test(r.text), r.text);
    r = await tool("browser_login", { account: "Compte admin" });
    check("le compte admin ne se tape pas dans Office", r.bad && /liée au compte « Compte office »/.test(r.text), r.text);
    r = await tool("browser_open", { url: `${AT}/x`, identity: "Personne" });
    check("une identité inconnue se dit", r.bad && /aucune identité/.test(r.text), r.text);
    r = await tool("browser_act", { action: "click", target: "Se déconnecter", identity: "Office" });
    check("se déconnecter exprès n'est pas défait", /Mot de passe/.test(r.text) && !/rouverte/.test(r.text), r.text);
    const m = tries.length;
    r = await tool("browser_open", { url: `${AT}/agent2` });
    check("une page qui réclame la connexion : session rouverte, et dite", /l'a rouverte avec le compte « Compte office »/.test(r.text) && /"office"/.test(r.text) && /\/agent2/.test(r.text), r.text);
    check("en un essai", tries.slice(m).join() === "office:ok", tries.slice(m).join());

    // ── Un mot de passe périmé ne se tape qu'une fois.
    passwords[OFFICE] = "changé-depuis";
    const third = await make("Troisième");
    const k = tries.length;
    r = await tool("browser_open", { url: `${AT}/agent3`, identity: "Troisième" });
    check("un compte refusé se dit", /n'a pas accepté/.test(r.text), r.text);
    r = await tool("browser_open", { url: `${AT}/agent4` });
    await tool("browser_open", { url: `${AT}/agent5` });
    check("et n'est plus retenté", tries.slice(k).join() === "office:non" && /plus d'essai automatique/.test(r.text), `${tries.slice(k).join()} ${r.text}`);
    check("l'écran le sait", (await list()).find((i) => i.id === third.id).paused === true);
    await invoke(page, "vault_save", { projectId: PID, entry: officeEntry, login: OFFICE, password: "changé-depuis" });
    r = await tool("browser_open", { url: `${AT}/agent6` });
    check("le compte corrigé, la session se rouvre", /"office"/.test(r.text), r.text);

    // ── Effacer l'une sans toucher à l'autre, puis supprimer.
    await adminTab.goto(`${AT}/accueil`);
    check("l'humain et l'agent partagent chaque identité", !!(await says(adminTab, "admin")), adminTab.url());
    await page.locator('[class*="TitleBar"] button').first().click();
    await page.getByRole("button", { name: "Réglages", exact: false }).first().click();
    await page.getByRole("button", { name: "Aperçu", exact: true }).first().click();
    const row = page.locator("[class*=Identities] [class*=entry]", { has: page.getByText("Office", { exact: true }) });
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, "identity-3-reglages.png") });
    await row.getByRole("button", { name: "Effacer les données" }).click();
    await row.getByRole("button", { name: "Effacer et déconnecter" }).click();
    check("effacer les données d'une identité", !!(await until(async () => /Données de « Office » effacées/.test(await page.locator("[class*=Identities]").innerText()), 30_000)));
    const cookies = async (web) => (await web.contexts()[0].cookies(AT)).length;
    check("elle est déconnectée, pas l'autre", (await cookies(officeWeb)) === 0 && (await cookies(adminWeb)) === 1);
    await row.getByRole("button", { name: "Supprimer", exact: true }).click();
    await row.getByRole("button", { name: "Supprimer avec ses sessions" }).click();
    check("supprimer une identité ferme ses onglets, pas les autres", !!(await until(async () => (await tabs()).length > 0 && (await tabs()).every((t) => t.identity !== office.id) && (await tabs()).some((t) => t.identity === ""))), JSON.stringify(await tabs()));
    check("sans erreur", !!(await until(async () => (await list()).every((i) => i.id !== office.id))) && (await page.locator("[class*=Identities] [class*=error]").count()) === 0);
    check("son dossier disparaît", !!(await until(() => !fs.existsSync(OFFICE_DIR), 40_000)));
    check("celle par défaut ne se supprime pas", /ne se supprime pas/.test(await refused(page, "identity_delete", { projectId: PID, id: "" })));

    const said = heard.join("\n");
    check("aucun outil n'a rendu un mot de passe", ![...Object.values(USERS), "changé-depuis"].some((s) => said.includes(s)));
    const kept = ["identities.json", "vault-refused.json", "preview-tabs.json"].map((f) => { try { return fs.readFileSync(path.join(CONFIG, f), "utf8"); } catch { return ""; } }).join();
    check("ni les réglages", ![...Object.values(USERS), ADMIN, OFFICE].some((s) => kept.includes(s)));
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "identity-echec.png") }).catch(() => {});
  } finally {
    // Les comptes d'essai vivent dans le magasin de Windows : on les retire.
    for (const e of await invoke(page, "vault_list", { projectId: PID }).catch(() => [])) await invoke(page, "vault_delete", { projectId: PID, id: e.id }).catch(() => {});
    check("les comptes supprimés quittent le magasin de Windows", !execSync("cmdkey /list", { encoding: "latin1" }).includes(`${PID}/vault:`));
    sweep();
    site.close();
    await sleep(1000);
    fs.rmSync(URL_FILE, { force: true });
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
