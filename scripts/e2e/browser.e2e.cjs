// Le navigateur des agents, le coffre et le bouton d'essai, de bout en bout : un
// projet jetable, un petit site avec une vraie page de connexion.
//
//   PW=<chemin de playwright-core> node scripts/e2e/browser.e2e.cjs [--agent]
//
// après le build d'essai (voir desktop.e2e.mjs). Un tour d'agent d'un mot sert à
// obtenir l'adresse des outils ; ils sont ensuite appelés pour de vrai, comme le
// ferait Claude Code. `--agent` : un agent doit en plus s'en servir seul.
//
// **Le port de débogage est 0 partout** : le client et le service ouvrent le même
// dossier de navigateur, et WebView2 le refuse si leurs arguments diffèrent.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execSync, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve(process.env.BV_SHOTS || "mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const LOCAL = path.join(process.env.LOCALAPPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const PID = "browser-project";
const LOGIN = "camille@exemple.test";
const PASSWORD = "S3cret &é-très long!";
const NOTE = "Compte de démonstration : lecture seule, ne supprime rien.";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + String(d).slice(0, 900)}`);
};
async function until(fn, ms = 20_000, step = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}
const ps = (script) =>
  execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
/** Les fenêtres des agents, telles que Windows les voit. `close` : leur croix. */
const agentWindows = (close = false) =>
  JSON.parse(
    ps(`Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W { delegate bool P(IntPtr h, IntPtr l); public struct R { public int l, t, r, b; }
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
[DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
[DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
[DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
[DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int i);
[DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
public static string All(int[] pids, bool close) { var o = new List<string>();
EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var t = new StringBuilder(200); GetWindowTextW(h, t, 200);
if (Array.IndexOf(pids, (int)p) >= 0 && t.ToString().EndsWith("d'un agent")) { int k; DwmGetWindowAttribute(h, 14, out k, 4); R r; GetWindowRect(h, out r);
// WM_NCHITTEST en haut de la fenêtre : 2, une barre de titre par où la tirer.
bool bar = (int)SendMessageW(h, 0x84, IntPtr.Zero, (IntPtr)(((r.t + 14) << 16) | ((r.l + 300) & 0xffff))) == 2;
o.Add("{\\"visible\\":" + (IsWindowVisible(h) ? "true" : "false") + ",\\"veiled\\":" + (k != 0 ? "true" : "false") + ",\\"onScreen\\":" + (MonitorFromWindow(h, 0) != IntPtr.Zero ? "true" : "false") + ",\\"bar\\":" + (bar ? "true" : "false") + ",\\"ghost\\":" + ((GetWindowLongW(h, -20) & 0x08000080) == 0x08000080 ? "true" : "false") + "}");
if (close) PostMessageW(h, 0x10, IntPtr.Zero, IntPtr.Zero); } return true; }, IntPtr.Zero); return "[" + string.Join(",", o) + "]"; } }
"@
[W]::All([int[]]@(Get-Process better-vibes | Where-Object { $_.Path -eq '${EXE}' } | ForEach-Object { $_.Id }), $${close})`)
  );
/** Seulement l'exécutable de l'essai, par son chemin entier : jamais l'app installée. */
function sweep() {
  try {
    ps(`Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force`);
  } catch {}
}
/** L'adresse des outils de la conversation, que seule une construction d'essai écrit. */
const URL_FILE = path.join(os.tmpdir(), `bv-mcp-${process.pid}`);

const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
const invoke = (p, cmd, args = {}) => p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const refused = (p, cmd, args) => invoke(p, cmd, args).then(() => "", (e) => String(e?.message ?? e));
/** Le navigateur d'un dossier de données, une fois qu'il a écrit son port. */
async function attach(dir, ms = 40_000) {
  const file = path.join(dir, "EBWebView", "DevToolsActivePort");
  return until(async () => {
    const port = fs.readFileSync(file, "utf8").split("\n")[0].trim();
    return chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  }, ms, 700);
}
const pagesOf = (b) => b.contexts().flatMap((c) => c.pages());

// Un site avec session. Le cookie n'a pas de durée : il ne vit que dans le
// navigateur ouvert, le cas le plus dur à partager.
const SITE = `
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
const port = Number(process.argv[2]);
const html = (r, body, code = 200) => { r.writeHead(code, { "content-type": "text/html; charset=utf-8" }); r.end("<!doctype html><title>Démo</title><style>body{font:16px sans-serif;margin:30px}</style>" + body); };
createServer(async (q, r) => {
  const url = new URL(q.url, "http://x");
  const inside = /sid=ok/.test(q.headers.cookie ?? "");
  if (url.pathname === "/login" && q.method === "POST") {
    let b = ""; for await (const c of q) b += c;
    const f = new URLSearchParams(b);
    const ok = f.get("email") === ${JSON.stringify(LOGIN)} && f.get("password") === ${JSON.stringify(PASSWORD)};
    appendFileSync(process.env.SITE_LOG ?? "essais.log", (ok ? "ok" : "non") + "\\n");
    if (ok) { r.writeHead(303, { location: "/", "set-cookie": "sid=ok; Path=/; HttpOnly" }); return r.end(); }
    return html(r, "<p>Refusé</p>" + form, 401);
  }
  if (url.pathname === "/bavarde") return html(r, "<h1>Bavarde</h1><p>Ton mot de passe est " + ${JSON.stringify(PASSWORD.replace("&", "&amp;"))} + "</p>");
  if (url.pathname === "/login") return inside ? (r.writeHead(303, { location: "/" }), r.end()) : html(r, form);
  if (!inside) { r.writeHead(303, { location: "/login" }); return r.end(); }
  html(r, \`<h1>Clients</h1><p id=ou>servi par \${basename(process.cwd())}</p>
<label>Nom <input id=nom></label>
<label>Ville <select id=ville><option value=p>Paris</option><option value=l>Lyon</option></select></label>
<button id=ajouter>Ajouter</button> <button id=vider>Tout supprimer</button> <button id=casse>Casser</button>
<a href="/fiche" target=_blank>Voir la fiche</a>
<ul id=liste><li>Zoé, Paris</li></ul><div style="height:3000px"></div><p>Tout en bas</p>
<script>
const $ = (i) => document.getElementById(i);
$("ajouter").onclick = () => { const li = document.createElement("li"); li.textContent = $("nom").value + ", " + $("ville").selectedOptions[0].text; $("liste").append(li); };
$("vider").onclick = () => { if (confirm("Tout supprimer ?")) $("liste").innerHTML = ""; };
$("casse").onclick = () => { console.error("aïe"); pasDefini(); };
</script>\`);
}).listen(port, "localhost", () => console.log("http://localhost:" + port));
const form = \`<h1>Connexion</h1><form method=post action=/login>
<p><label>E-mail <input name=email type=email autocomplete=username></label></p>
<p><label>Mot de passe <input name=password type=password autocomplete=current-password></label></p>
<button type=submit>Se connecter</button></form>\`;
`;
const block = (o) => "```tester\n" + JSON.stringify(o) + "\n```\n";

(async () => {
  sweep();
  await sleep(1500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const PROJECT = path.join(os.tmpdir(), `bv-browser-${Date.now().toString(36)}`);
  const at = (...p) => path.join(PROJECT, ...p);
  const put = (p, text) => {
    fs.mkdirSync(path.dirname(at(p)), { recursive: true });
    fs.writeFileSync(at(p), typeof text === "string" ? text : JSON.stringify(text));
  };
  // Les outils du navigateur sont permis d'avance : personne n'est là pour dire oui.
  put(".claude/settings.local.json", { permissions: { defaultMode: "default", allow: ["mcp__better-vibes"] } });
  put("server.mjs", SITE);
  execSync("git init -q -b master && git add server.mjs && git -c user.name=e -c user.email=e@e commit -q -m un && git worktree add -q -b b worktrees/b", { cwd: PROJECT });
  put(".better-vibes/services.json", {
    services: [{ id: "web", name: "Le site", dir: "", command: "node server.mjs 4410", port: 4410, kind: "service", locks: [] }],
  });
  const CONV = "cbrowseressai";
  put(".better-vibes/conversations.json", [{ id: CONV, title: "Essai", pane: CONV, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }]);
  put(`.better-vibes/logs/transcript-${CONV}.json`, [
    { kind: "user", text: "Fais la page des clients." },
    {
      kind: "agent",
      text: [
        "C'est prêt.\n",
        block({ title: "La page Clients", path: "/clients", needs: ["web"], account: "Démo" }),
        block({ title: "Dans le worktree", path: "/wt", needs: [{ name: "Site du worktree", command: "node server.mjs 4412", dir: "worktrees/b", port: 4412 }], account: "Démo" }),
        block({ title: "Compte absent", path: "/", needs: ["web"], account: "Personne" }),
      ].join("\n"),
    },
  ]);
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({ projects: [{ id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] })
  );
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", locale: "fr" }));
  console.log(`projet jetable : ${PROJECT}`);

  let page;
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0", BV_SERVICE_DEBUG_PORT: "0", BV_MCP_URL_FILE: URL_FILE },
    });
    const b = await attach(LOCAL);
    if (!b) throw new Error("l'application ne s'ouvre pas");
    page = await until(async () => {
      for (const p of pagesOf(b)) if ((await labelOf(p)).startsWith("launcher")) return p;
    });
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);
    check("deux processus : la fenêtre et le service", Number(ps(`(Get-Process better-vibes | Where-Object { $_.Path -eq '${EXE}' }).Count`)) === 2);

    const card = (title) => page.locator("[class*=TestButton]", { has: page.locator("b", { hasText: title }) }).first();
    if (!(await until(async () => (await card("La page Clients").count()) > 0, 30_000))) {
      await page.getByText("Essai", { exact: true }).first().click();
      await until(async () => (await card("La page Clients").count()) > 0);
    }

    // ── Le coffre, par l'écran.
    await page.locator('[class*="TitleBar"] button').first().click();
    await page.getByRole("button", { name: "Réglages", exact: false }).first().click();
    await page.getByRole("button", { name: "Aperçu", exact: true }).first().click();
    await page.getByRole("button", { name: "Ajouter un compte" }).click();
    await page.getByLabel("Nom", { exact: true }).fill("Démo");
    await page.getByLabel("Page de connexion").fill("http://localhost:4410/login");
    await page.getByLabel("Identifiant").fill(LOGIN);
    await page.getByLabel("Mot de passe").fill(PASSWORD);
    await page.getByLabel(/Consigne/).fill(NOTE);
    await page.screenshot({ path: path.join(SHOTS, "browser-1-coffre.png") });
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    const kept = await until(async () => (await invoke(page, "vault_list", { projectId: PID }))[0]);
    check("un compte s'ajoute par l'écran", kept?.name === "Démo" && kept.note === NOTE, JSON.stringify(kept));
    check("ni l'identifiant ni le mot de passe ne remontent à l'écran", !JSON.stringify(kept).includes(LOGIN) && !JSON.stringify(kept).includes(PASSWORD));
    await page.screenshot({ path: path.join(SHOTS, "browser-2-compte.png") });
    // Un compte faux, et un compte d'un autre site.
    const add = (name, url, password) => invoke(page, "vault_save", { projectId: PID, entry: { id: "", name, url, note: "" }, login: LOGIN, password });
    await add("Périmé", "http://localhost:4410/login", "ancien-mot-de-passe");
    await add("Ailleurs", "https://example.com/login", "pour-ailleurs-seulement");
    check("changer un compte de site exige de ressaisir le mot de passe", /ressaisis/.test(await refused(page, "vault_save", { projectId: PID, entry: { ...kept, url: "https://example.com/" }, login: "", password: "" })));
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("button", { name: "Ajouter un compte" }).count()) === 0, 3000);

    // ── Le bouton.
    await card("La page Clients").scrollIntoViewIfNeeded();
    check("le fil montre un bouton, aucun cadre", (await card("La page Clients").getByRole("button", { name: "Ouvrir dans le navigateur pour tester" }).count()) === 1 && (await page.locator("iframe").count()) === 0);
    await page.screenshot({ path: path.join(SHOTS, "browser-3-bouton.png") });
    const press = (title) => card(title).getByRole("button").click();
    const idle = (title) => until(async () => (await card(title).getByRole("button", { name: "Ouvrir dans le navigateur pour tester" }).count()) === 1, 60_000);
    await press("La page Clients");
    const PROFILE = path.join(LOCAL, "browser", PID.replace(/[^a-z0-9]/gi, ""));
    // Un compte sans identité à lui s'ouvre dans un profil temporaire, pas dans la
    // session de l'humain.
    const own = await until(async () => (await invoke(page, "identity_list", { projectId: PID })).find((i) => i.temp && i.account === kept.id));
    const web = await attach(`${PROFILE}-${own?.id}`);
    const tab = (part) => until(async () => { for (const p of pagesOf(web)) if (p.url().includes(part)) return p; }, 30_000);
    let mine = await tab("4410/clients");
    check("un clic : serveur lancé, navigateur ouvert, connecté, sur la bonne page", !!mine && (await until(async () => /Clients/.test(await mine.locator("h1").innerText()))), pagesOf(web ?? { contexts: () => [] }).map((p) => p.url()).join(" "));
    await idle("La page Clients");
    check("sans message d'erreur", (await card("La page Clients").locator("p").count()) === 0, await card("La page Clients").innerText());
    const log = () => fs.readFileSync(at("essais.log"), "utf8").trim().split("\n");
    check("une seule connexion envoyée, la bonne", log().join() === "ok", log().join());
    await mine.screenshot({ path: path.join(SHOTS, "browser-4-humain.png") }).catch(() => {});
    const asked = new Promise((r) => mine.once("dialog", async (d) => { await d.dismiss(); r(d.message()); }));
    await mine.locator("#vider").click();
    check("un site qui demande confirmation la demande vraiment", (await Promise.race([asked, sleep(5000)])) === "Tout supprimer ?" && /Zoé/.test(await mine.locator("#liste").innerText()));
    await press("La page Clients");
    await idle("La page Clients");
    check("un second clic reprend l'onglet, sans se reconnecter", pagesOf(web).filter((p) => p.url().includes("4410/clients")).length === 1 && log().length === 1, pagesOf(web).map((p) => p.url()).join(" "));

    await press("Dans le worktree");
    const wt = await tab("4412/wt");
    check("le serveur d'un worktree : lancé, et la page vient de lui", !!wt && (await until(async () => /servi par b/.test(await wt.locator("#ou").innerText()))));
    await idle("Dans le worktree");
    await press("Compte absent");
    check("un compte inconnu se dit, avec ceux qui existent", await until(async () => /aucun compte « Personne ».*Démo/s.test(await card("Compte absent").innerText())), await card("Compte absent").innerText());

    // ── L'humain se connecte lui-même, dans sa session : elle n'avait rien reçu.
    await invoke(page, "open_preview", { url: "http://localhost:4410/clients", title: "Essai", projectId: PID });
    const home = await attach(PROFILE);
    mine = await until(() => pagesOf(home).find((p) => p.url().includes("4410/")));
    check("la session de l'humain n'est pas celle du bouton", await until(() => mine.url().includes("/login")), mine.url());
    await mine.locator("input[type=password]").fill(PASSWORD);
    await mine.locator("input:not([type=password]):not([type=hidden])").first().fill(LOGIN);
    await mine.keyboard.press("Enter");
    await until(() => mine.url().includes("/clients"));

    // ── Les outils, comme un agent les appelle.
    const box = page.locator('[contenteditable="true"]').first();
    await box.click();
    await page.keyboard.type("Réponds seulement « reçu », sans utiliser aucun outil.");
    await page.keyboard.press("Enter");
    const mcp = await until(() => fs.readFileSync(URL_FILE, "utf8"), 90_000, 1000);
    check("l'agent reçoit l'adresse des outils", !!mcp);
    if (!mcp) throw new Error("pas d'outils");
    const heard = [];
    const rpc = async (method, params) => {
      const r = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      return r.json();
    };
    const tool = async (name, args = {}) => {
      const r = await rpc("tools/call", { name, arguments: args });
      const parts = r.result?.content ?? [];
      const text = r.error?.message ?? parts.filter((c) => c.type === "text").map((c) => c.text).join("\n");
      heard.push(text);
      return { text, bad: !!r.error || !!r.result?.isError, image: parts.find((c) => c.type === "image")?.data };
    };
    const names = ((await rpc("tools/list", {})).result?.tools ?? []).map((t) => t.name).filter((n) => n.startsWith("browser_"));
    check("sept outils, pas un de plus", names.length === 7, names.join());

    let r = await tool("browser_read");
    check("lire sans page ouverte : on dit quoi faire", r.bad && /browser_open/.test(r.text), r.text);
    r = await tool("browser_open", { url: "http://localhost:4410/clients" });
    check("l'agent arrive connecté, par la session de l'humain", !r.bad && /heading "Clients"/.test(r.text) && /Zoé, Paris/.test(r.text), r.text);
    const unseen = (w) => w.length > 0 && w.every((x) => x.visible && x.veiled && !x.onScreen && x.ghost);
    const seen = (w) => w.length > 0 && w.every((x) => x.visible && !x.veiled && x.onScreen && x.bar && !x.ghost);
    let wins = agentWindows();
    check("sa fenêtre est invisible, et Windows la croit affichée", unseen(wins), JSON.stringify(wins));
    await page.locator('[class*="TitleBar"] button').first().click();
    await page.getByRole("button", { name: "Voir le navigateur de l'agent" }).waitFor();
    await page.screenshot({ path: path.join(SHOTS, "browser-8-menu.png") });
    await page.getByRole("button", { name: "Voir le navigateur de l'agent" }).click();
    wins = await until(() => { const w = agentWindows(); return seen(w) && w; }, 10_000);
    check("le menu la montre, avec une barre pour la déplacer", !!wins, JSON.stringify(agentWindows()));
    agentWindows(true);
    wins = await until(() => { const w = agentWindows(); return unseen(w) && w; }, 10_000);
    check("sa croix la recache sans la fermer", !!wins, JSON.stringify(agentWindows()));
    check("et le menu le sait", (await invoke(page, "browser_view", { projectId: PID })).shown === false);
    await page.locator('[class*="TitleBar"] button').first().click();
    await page.getByRole("button", { name: "Fermer les navigateurs des agents" }).waitFor();
    await page.screenshot({ path: path.join(SHOTS, "browser-9-fermer.png") });
    await page.getByRole("button", { name: "Fermer les navigateurs des agents" }).click();
    check("« Fermer les navigateurs des agents » les ferme", await until(() => agentWindows().length === 0, 10_000), JSON.stringify(agentWindows()));
    r = await tool("browser_read");
    check("l'agent apprend que sa page est fermée", r.bad && /aucune page ouverte/.test(r.text), r.text);
    r = await tool("browser_open", { url: "http://localhost:4410/clients" });
    check("et peut la rouvrir", !r.bad && /heading "Clients"/.test(r.text), r.text);
    check("la consigne lui est rappelée, sans qu'il se soit connecté", r.text.includes(NOTE), r.text);
    const ref = (text, label) => new RegExp(`"${label}" \\[(e\\d+)\\]`).exec(text)?.[1];
    check("ce qui se manipule porte une référence", !!ref(r.text, "Ajouter") && !!ref(r.text, "Nom"), r.text);

    const add1 = ref(r.text, "Ajouter");
    await tool("browser_act", { action: "type", target: ref(r.text, "Nom"), text: "Ada" });
    await tool("browser_act", { action: "select", target: "Ville", text: "Lyon" });
    await tool("browser_act", { action: "click", target: add1 });
    r = await tool("browser_read", { find: "ada" });
    check("taper, choisir, cliquer : la page a changé", /Ada, Lyon/.test(r.text) && !/Zoé/.test(r.text), r.text);
    r = await tool("browser_act", { action: "click", target: "Tout supprimer" });
    check("une confirmation reçoit non, et l'agent le sait", /répondu non/.test(r.text) && /Zoé/.test((await tool("browser_read")).text), r.text);
    r = await tool("browser_act", { action: "click", target: "Tout supprimer", accept_dialog: true });
    check("oui seulement s'il le demande", /répondu oui/.test(r.text) && !/Zoé/.test((await tool("browser_read")).text), r.text);
    await tool("browser_act", { action: "click", target: "Casser" });
    r = await tool("browser_console");
    check("les erreurs de la page", /aïe/.test(r.text) && /pasDefini/.test(r.text), r.text);
    r = await tool("browser_act", { action: "scroll" });
    check("défiler", /Défilé : [1-9]/.test(r.text), r.text);
    r = await tool("browser_act", { action: "click", target: "Voir la fiche" });
    check("un lien qui ouvre un onglet reste dans sa page", /4410\/fiche/.test((await tool("browser_read")).text), r.text);
    check("une cible absente se dit", /rien de visible/.test((await tool("browser_act", { action: "click", target: "Nulle part" })).text));

    r = await tool("browser_screenshot");
    const png = Buffer.from(r.image ?? "", "base64");
    const file = /`([^`]+\.png)`/.exec(r.text)?.[1];
    check("une capture, avec son fichier", png.length > 5000 && !!file && (fs.existsSync(file) || fs.existsSync(at(file))), `${png.length} ${r.text}`);
    fs.writeFileSync(path.join(SHOTS, "browser-5-agent.png"), png);
    await tool("browser_open", { url: "http://localhost:4410/clients", width: 390 });
    r = await tool("browser_screenshot");
    check("à la largeur d'un téléphone", Buffer.from(r.image ?? "", "base64").readUInt32BE(16) === 390);
    fs.writeFileSync(path.join(SHOTS, "browser-6-telephone.png"), Buffer.from(r.image ?? "", "base64"));

    r = await tool("browser_open", { url: "http://localhost:4410/bavarde" });
    check("un mot de passe affiché par le site est masqué", /\[mot de passe du coffre\]/.test(r.text), r.text);
    r = await tool("browser_screenshot");
    check("et la capture est refusée", r.bad && !r.image, r.text);
    r = await tool("browser_open", { url: "file:///C:/Windows/win.ini" });
    check("pas de fichier du poste", r.bad, r.text);
    r = await tool("browser_open", { url: "http://localhost:4499/" });
    check("un serveur arrêté se dit", r.bad && /aucun serveur ne répond/.test(r.text), r.text);

    // ── Effacer : tout le monde est dehors, l'humain compris.
    const clear = await refused(page, "browser_clear", { projectId: PID });
    check("effacer les données de navigation", clear === "", clear);
    await mine.reload().catch(() => {});
    check("l'humain est déconnecté", await until(async () => mine.url().includes("/login")), mine.url());
    r = await tool("browser_open", { url: "http://localhost:4410/clients" });
    check("l'agent aussi", /4410\/login/.test(r.text) && /Mot de passe/.test(r.text), r.text);

    // ── La connexion de l'agent.
    const tries = log().length;
    r = await tool("browser_login", { account: "Ailleurs" });
    // Le compte mène à son propre site ; sur celui-ci, rien ne doit être tapé.
    check("le compte d'un autre site n'est pas tapé ici", log().length === tries && r.bad, r.text);
    await tool("browser_open", { url: "http://localhost:4410/login" });
    r = await tool("browser_login", { account: "Périmé" });
    check("un compte refusé : une seule tentative, et on le dit", r.bad && /n'a pas accepté/.test(r.text) && log().slice(tries).join() === "non", `${log().join()} ${r.text}`);
    r = await tool("browser_login", { account: "démo" });
    check("l'agent se connecte par le nom du compte", !r.bad && /Connexion faite/.test(r.text) && /heading "Clients"/.test(r.text), r.text);
    check("avec la consigne", r.text.includes(NOTE), r.text);
    r = await tool("browser_login", { account: "Démo" });
    check("déjà connecté : rien n'est retapé", /déjà ouverte/.test(r.text) && log().length === tries + 2, `${log().join()} ${r.text}`);
    await mine.goto("http://localhost:4410/clients").catch(() => {});
    check("et l'humain se retrouve connecté", await until(async () => /Clients/.test(await mine.locator("h1").innerText())), mine.url());

    if (process.argv.includes("--agent")) {
      await invoke(page, "browser_clear", { projectId: PID });
      const before = log().length;
      await box.click();
      await page.keyboard.type("Va sur http://localhost:4410/clients et dis-moi le nom du seul client de la liste. Termine en me donnant de quoi essayer la page moi-même.");
      await page.keyboard.press("Enter");
      const count = () => page.locator("[class*=TestButton] button").count();
      const start = await count();
      const done = await until(async () => (await count()) > start && /Zoé/.test(await page.locator("body").innerText()), 240_000, 1500);
      check("un vrai agent se connecte seul, lit la page, et pose un bouton", !!done && log().length === before + 1, log().join());
      await page.screenshot({ path: path.join(SHOTS, "browser-7-agent.png") });
      check("son tour fini, son navigateur se ferme", await until(() => agentWindows().length === 0, 60_000, 2000), JSON.stringify(agentWindows()));
    }

    // ── Rien n'a fui.
    const said = heard.join("\n");
    check("aucun outil n'a rendu un mot de passe ni l'identifiant", ![PASSWORD, LOGIN, "ancien-mot-de-passe", "pour-ailleurs-seulement"].some((s) => said.includes(s)));
    const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
    const leaks = [...files(at(".better-vibes")), ...files(CONFIG)].filter((f) => { try { return fs.readFileSync(f).includes(PASSWORD); } catch { return false; } });
    check("ni aucun fichier du projet ou des réglages", leaks.length === 0, leaks.join());

    // ── La page d'agent qui se ferme n'emporte pas l'application.
    check("l'application est toujours là, en deux processus", Number(ps(`(Get-Process better-vibes | Where-Object { $_.Path -eq '${EXE}' }).Count`)) === 2);
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "browser-echec.png") }).catch(() => {});
  } finally {
    // Les comptes d'essai vivent dans le magasin de Windows : on les retire.
    const left = await invoke(page, "vault_list", { projectId: PID }).catch(() => []);
    for (const e of left) await invoke(page, "vault_delete", { projectId: PID, id: e.id }).catch(() => {});
    const stored = execSync("cmdkey /list", { encoding: "latin1" });
    check("les comptes supprimés quittent le magasin de Windows", !stored.includes(`${PID}/vault:`));
    sweep();
    await sleep(1500);
    fs.rmSync(URL_FILE, { force: true });
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
