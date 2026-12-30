// Le navigateur intégré, sur un site qui lui veut du mal et des pages qui
// piègent : le script isolé, les gestes des agents, les appareils, les popups,
// les onglets. Un projet jetable, rien d'autre.
//
//   PW=<chemin de playwright-core> node scripts/e2e/tabs.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Un tour d'agent d'un mot sert à
// obtenir l'adresse des outils (voir browser.e2e.cjs, dont ceci est la suite).
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execFileSync } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve(process.env.BV_SHOTS || "mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const LOCAL = path.join(process.env.LOCALAPPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const PID = "tabs-project";
const PORT = Number(process.env.BV_PORT || 4437);
const A = `http://localhost:${PORT}`;
// Même serveur, autre site : ses cadres vivent dans un autre processus.
const B = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${d && !ok ? " — " + String(d).slice(0, 900) : ""}`);
};
async function until(fn, ms = 15_000, step = 150) {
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
/** Seulement l'exécutable de l'essai, par son chemin entier : jamais l'app installée. */
function sweep() {
  try {
    ps(`Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force`);
  } catch {}
}
const URL_FILE = path.join(os.tmpdir(), `bv-mcp-${process.pid}`);
const windowOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
const viewOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWebview.label).catch(() => "?");
const invoke = (p, cmd, args = {}) => p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
async function attach(dir, ms = 40_000) {
  const file = path.join(dir, "EBWebView", "DevToolsActivePort");
  return until(async () => {
    const port = fs.readFileSync(file, "utf8").split("\n")[0].trim();
    return chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  }, ms, 700);
}
const pagesOf = (b) => b.contexts().flatMap((c) => c.pages());

const PAGES = {
  // Tout ce qu'une page peut détourner avant nous l'est ici.
  "/hostile": `<h1>Hostile</h1><a id=lien href="/b">Lien</a>
<script>
window.vu = [];
for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) window[k] = new Proxy(window[k], {
  apply: (t, me, a) => { vu.push(k + " " + a[0]); return Reflect.apply(t, me, a); },
  construct: (t, a) => { vu.push(k + " " + a[0]); return Reflect.construct(t, a); } });
navigator.sendBeacon = (u) => { vu.push("beacon " + u); return true; };
const parse = JSON.stringify; JSON.stringify = function (...a) { vu.push("json " + parse(a[0])); return parse.apply(this, a); };
window.forge = () => {
  const o = { bubbles: true, cancelable: true, view: window };
  dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", ...o }));
  const el = document.querySelector("h1");
  for (const t of ["mousemove", "mousedown"]) el.dispatchEvent(new MouseEvent(t, { clientX: 40, clientY: 40, altKey: true, ...o }));
  document.getElementById("lien").dispatchEvent(new MouseEvent("auxclick", { button: 1, ...o }));
  document.getElementById("lien").dispatchEvent(new MouseEvent("mousedown", { button: 1, ...o }));
  document.getElementById("lien").dispatchEvent(new MouseEvent("mouseup", { button: 1, ...o }));
  window.open("/b");
};
// Lancé par la page elle-même : appelé d'ici, ce serait un geste de l'humain.
if (location.search) setTimeout(forge, 1500);
</script>`,
  "/b": `<title>Page B</title><h1>Page B</h1>`,
  "/lente": `<title>Lente</title><h1>Lente</h1>`,
  "/liens": `<title>Liens</title><h1>Liens</h1><p><a id=plain href="/b?molette">Molette</a> <a id=blank target=_blank href="/b?blank">Nouvel onglet</a></p>
<button id=google>Se connecter</button> <button id=onglet>Ouvrir un onglet</button> <p id=etat>dehors</p>
<script>
document.getElementById("google").onclick = () => window.open("${B}/idp", "idp", "width=420,height=520");
document.getElementById("onglet").onclick = () => window.open("${B}/idp?onglet", "_blank");
addEventListener("message", (e) => { if (e.origin === "${B}") document.getElementById("etat").textContent = "connecté : " + e.data; });
</script>`,
  "/idp": `<title>Fournisseur</title><h1>Fournisseur</h1><button id=oui>Autoriser</button>
<script>document.getElementById("oui").onclick = () => { opener.postMessage("jeton", "${A}"); window.close(); };</script>`,
  "/calme": `<title>Calme</title><h1>Calme</h1><button onclick="this.after(' ajouté')">Ajouter</button><p>Autre texte</p>`,
  "/animee": `<title>Animée</title><style>@keyframes t{to{transform:rotate(360deg)}}i{display:inline-block;width:20px;height:20px;background:red;animation:t 1s linear infinite}</style>
<h1>Animée</h1><i></i><b id=h></b><div id=d></div><button onclick="this.after(' ajouté')">Ajouter</button>
<script>let n=0;setInterval(()=>{h.textContent=++n},50);(function f(){d.style.width=(n%50)+"px";requestAnimationFrame(f)})()</script>`,
  "/differee": `<title>Différée</title><h1>Différée</h1><button onclick="fetch('/lent.json').then(r=>r.text()).then(t=>{document.querySelector('p').textContent=t})">Charger</button><p>avant</p>`,
  "/fichier": `<title>Fichier</title><h1>Fichier</h1><p><label>Commentaire <input id=c></label></p><p><label>Pièce jointe <input id=f type=file></label></p>
<p><label>Date <input id=d type=date></label></p><p><label>Figé <input id=g readonly value=fixe></label></p>`,
  "/paiement": `<title>Paiement</title><h1>Paiement</h1><iframe title="Carte bancaire" src="${B}/carte" width=300 height=80></iframe><iframe title="Même site" src="/b" width=300 height=80></iframe>
<div id=hote></div><script>const s=hote.attachShadow({mode:"closed"});s.innerHTML='<iframe title="Captcha" src="${B}/captcha" width=300 height=80></iframe>'</script>`,
  "/carte": `<label>Numéro <input id=numero></label>`,
  "/captcha": `<p>Je ne suis pas un robot</p>`,
  "/appareil": `<title>Appareil</title><meta name=viewport content="width=device-width,initial-scale=1"><style>body{margin:0;font:16px sans-serif}</style><h1>Appareil</h1><button onclick="this.after(' touché')" ontouchstart="this.after(' doigt')">Toucher</button><pre id=p></pre>
<script>const dit=()=>{p.textContent=[innerWidth,innerHeight,devicePixelRatio,navigator.maxTouchPoints,matchMedia("(pointer:coarse)").matches,/iPhone/.test(navigator.userAgent)?"iphone":/Android/.test(navigator.userAgent)?"android":"autre"].join("|")};dit();addEventListener("resize",dit)</script>`,
  "/confirme": `<title>Confirme</title><h1>Confirme</h1><script>setTimeout(()=>{document.title=confirm("Vraiment ?")?"oui":"non"},1500)</script>`,
};
const seen = [];
const site = http.createServer(async (q, r) => {
  const p = new URL(q.url, A).pathname;
  seen.push(q.url);
  if (p === "/vide") return r.writeHead(204).end();
  if (p === "/telecharge") return r.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=facture.bin" }).end("x");
  if (p === "/muet") return;
  if (p === "/lente") await sleep(2500);
  if (p === "/lent.json") { await sleep(900); return r.end("arrivé"); }
  if (!PAGES[p]) return r.writeHead(404).end();
  r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  r.end("<!doctype html>" + PAGES[p]);
});

(async () => {
  sweep();
  await sleep(1500);
  await new Promise((ok, no) => site.once("error", no).listen(PORT, "127.0.0.1", ok));
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const PROJECT = path.join(os.tmpdir(), `bv-tabs-${Date.now().toString(36)}`);
  const put = (p, v) => {
    fs.mkdirSync(path.dirname(path.join(PROJECT, p)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, p), JSON.stringify(v));
  };
  const CONV = "ctabsessai";
  put(".claude/settings.local.json", { permissions: { defaultMode: "default", allow: ["mcp__better-vibes"] } });
  put(".better-vibes/conversations.json", [{ id: CONV, title: "Essai", pane: CONV, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }]);
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({ projects: [{ id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] })
  );
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", locale: "fr" }));

  let page, chrome;
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0", BV_SERVICE_DEBUG_PORT: "0", BV_MCP_URL_FILE: URL_FILE },
    });
    const b = await attach(LOCAL);
    page = await until(async () => {
      for (const p of pagesOf(b)) if ((await windowOf(p)).startsWith("launcher")) return p;
    }, 30_000);
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);
    await sleep(2500);

    // ── L'humain ouvre le navigateur.
    const bar = () => until(async () => {
      for (const p of pagesOf(b)) if (/^preview.*-chrome$/.test(await viewOf(p))) return p;
    }, 20_000);
    const show = (p) => invoke(page, "open_preview", { url: A + p, title: "Essai", projectId: PID });
    await show("/hostile");
    chrome = await bar();
    const label = (await viewOf(chrome)).replace(/-chrome$/, "");
    const web = await attach(path.join(LOCAL, "browser", PID.replace(/[^a-z0-9]/gi, "")));
    const tab = (part, ms = 15_000) => until(async () => pagesOf(web).find((p) => p.url().includes(part)), ms);
    const tabs = () => invoke(chrome, "preview_tabs", { label });
    const active = async () => (await tabs())[await invoke(chrome, "preview_active", { label })];
    const act = (what) => invoke(chrome, "preview_do", { label, what });
    const goTo = (p) => invoke(chrome, "preview_navigate", { label, url: A + p });
    const shot = (n) => chrome.screenshot({ path: path.join(SHOTS, `tabs-${n}.png`) }).catch(() => {});

    // Playwright ne suit pas une page née d'une autre et posée dans un onglet :
    // on lui parle directement.
    const raw = async (part, expression) => {
      const port = fs.readFileSync(path.join(LOCAL, "browser", PID.replace(/[^a-z0-9]/gi, ""), "EBWebView", "DevToolsActivePort"), "utf8").split("\n")[0].trim();
      const l = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      const all = l.filter((x) => x.url.includes(part));
      if (all.length > 1) return (await Promise.all(all.map((t) => ask(t, expression)))).join(" / ");
      return all.length ? ask(all[0], expression) : null;
    };
    const ask = async (t, expression) => {
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
      const out = new Promise((ok) => (ws.onmessage = (m) => ok(JSON.parse(m.data).result?.result?.value)));
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, userGesture: true } }));
      const v = await Promise.race([out, sleep(3000)]);
      ws.close();
      return v;
    };

    // ── 1. Un site hostile ne voit rien, et n'imite rien.
    const evil = await tab("/hostile");
    if (!evil) throw new Error(`pas de page : ${JSON.stringify(await tabs())} ; vues ${pagesOf(web).map((p) => p.url())} ; vraie adresse ${await raw("", "location.href")} ; demandes ${seen}`);
    await sleep(1200);
    const see = () => evil.evaluate(() => ({
      vu: window.vu,
      noms: Object.getOwnPropertyNames(window).filter((k) => /^__bv|better/i.test(k)),
      appels: performance.getEntriesByType("resource").map((e) => e.name).filter((n) => !n.startsWith(location.origin)),
    }));
    let v = await see();
    check("notre script ne passe par rien que la page puisse détourner", v.vu.length === 0, JSON.stringify(v));
    check("et ne laisse aucun nom dans sa fenêtre", v.noms.length === 0, v.noms.join());
    check("aucune adresse locale dans ses requêtes", v.appels.length === 0, v.appels.join());
    await chrome.locator("[class*=mic]").first().click();
    const heardChrome = await chrome.evaluate(() => {
      window.__dits = [];
      const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
      return invoke("plugin:event|listen", { event: "preview://annotate", target: { kind: "Any" }, handler: transformCallback((e) => window.__dits.push(e.payload)) });
    });
    void heardChrome;
    const said = () => chrome.evaluate(() => window.__dits);
    const before = (await tabs()).length;
    await goTo("/hostile?seule");
    await sleep(4000);
    check("de faux gestes n'ouvrent pas d'onglet", (await tabs()).length === before, JSON.stringify(await tabs()));
    check("et ne déclenchent pas le micro", !(await said()).some((d) => d.phase === "start"), JSON.stringify(await said()));
    // Les vrais, eux, marchent : le micro est refusé ou absent, peu importe ici.
    await evil.keyboard.down("Alt");
    await evil.mouse.move(60, 40);
    await evil.mouse.down();
    await sleep(500);
    await evil.mouse.up();
    await evil.keyboard.up("Alt");
    const start = await until(async () => (await said()).find((d) => d.phase === "start"));
    check("une vraie annotation arrive, avec son élément", start?.project === PID && start.element?.tag === "h1", JSON.stringify(await said()));
    v = await see();
    check("sans que la page en sache rien", v.vu.length === 0 && v.noms.length === 0 && v.appels.length === 0, JSON.stringify(v));
    await chrome.locator("[class*=mic]").first().click();

    // ── 5. Les liens et les popups.
    await goTo("/liens");
    const links = await tab("/liens");
    await links.locator("#plain").click({ button: "middle" });
    check("clic molette : un onglet à côté, sans quitter la page", !!(await tab("/b?molette")) && (await active()).url.endsWith("/liens"), JSON.stringify(await tabs()));
    await links.locator("#blank").click();
    check("un lien vers un nouvel onglet l'ouvre et y va", !!(await tab("/b?blank")) && (await until(async () => (await active()).url.endsWith("/b?blank"))), JSON.stringify(await tabs()));
    check("le titre de l'onglet est celui de la page", await until(async () => (await active()).title === "Page B"), JSON.stringify(await active()));
    await invoke(chrome, "preview_tab_select", { label, id: (await tabs()).find((t) => t.url.endsWith("/liens")).id });
    const count = (await tabs()).length;
    await links.locator("#google").click();
    let idp = await tab("/idp");
    check("« Se connecter avec… » ouvre une petite fenêtre, pas un onglet", !!idp && (await tabs()).length === count, JSON.stringify(await tabs()));
    await idp?.locator("#oui").click().catch(() => {});
    check("elle rend la connexion à la page qui l'a ouverte", await until(async () => /connecté : jeton/.test(await links.locator("#etat").innerText())), await links.locator("#etat").innerText());
    check("et se ferme", await until(async () => !pagesOf(web).some((p) => p.url().includes("/idp"))), pagesOf(web).map((p) => p.url()).join(" "));
    await links.evaluate(() => (document.getElementById("etat").textContent = "dehors"));
    await links.locator("#onglet").click();
    check("sans taille, c'est un onglet", (await until(async () => (await active()).title === "Fournisseur")) && (await tabs()).length === count + 1, JSON.stringify(await tabs()));
    check("qui garde le lien avec sa page", (await raw("/idp?onglet", "!!opener")) === true);
    check("et n'en sait pas plus que les autres", (await raw("/idp?onglet", "Object.getOwnPropertyNames(window).filter((k) => /^__bv|better/i.test(k)).length")) === 0);
    await raw("/idp?onglet", "document.getElementById('oui').click()");
    check("la connexion revient aussi par là", await until(async () => /connecté/.test(await links.locator("#etat").innerText())));
    check("l'onglet qui se ferme quitte la rangée", await until(async () => (await tabs()).length === count, 5000), JSON.stringify(await tabs()));

    // ── Chargement, retour, zoom.
    await invoke(chrome, "preview_tab_select", { label, id: (await tabs()).find((t) => t.url.endsWith("/liens")).id });
    void goTo("/lente");
    check("une page en route se voit", await until(async () => (await active()).loading, 2000, 50));
    await shot("1-chargement");
    check("puis s'arrête de tourner", await until(async () => !(await active()).loading));
    await goTo("/lente?2");
    await until(async () => (await active()).loading, 2000, 50);
    await act("stop");
    check("on peut l'arrêter", await until(async () => !(await active()).loading, 1500, 50));
    await act("back");
    await sleep(800);
    await act("back");
    await sleep(800);
    await act("back");
    await sleep(800);
    check("« Précédent » ne mène jamais à la page vide", (await active()).url.startsWith(A), JSON.stringify(await active()));
    await act("zoom-in");
    check("zoom", await until(async () => (await active()).zoom === 1.1) && (await until(async () => (await chrome.getByText("110 %").count()) === 1)), JSON.stringify(await active()));
    await act("zoom-reset");
    check("et retour à 100 %", await until(async () => (await active()).zoom === 1) && (await until(async () => (await chrome.getByText("110 %").count()) === 0)));

    // ── Les raccourcis, le clavier dans la barre.
    const n0 = (await tabs()).length;
    await chrome.bringToFront().catch(() => {});
    await chrome.keyboard.press("Control+t");
    check("Ctrl+T ouvre un onglet", await until(async () => (await tabs()).length === n0 + 1), JSON.stringify(await tabs()));
    await goTo("/b?rouvert");
    await tab("/b?rouvert");
    await chrome.keyboard.press("Control+w");
    check("Ctrl+W le ferme", await until(async () => (await tabs()).length === n0));
    await chrome.keyboard.press("Control+Shift+T");
    check("Ctrl+Maj+T le rouvre", await until(async () => (await active()).url.endsWith("/b?rouvert") && (await tabs()).length === n0 + 1), JSON.stringify(await tabs()));
    await chrome.keyboard.press("Control+1");
    check("Ctrl+1 va au premier", await until(async () => (await invoke(chrome, "preview_active", { label })) === 0));
    await chrome.keyboard.press("Control+Shift+Tab");
    check("Ctrl+Maj+Tab tourne", await until(async () => (await invoke(chrome, "preview_active", { label })) === n0));

    // ── Trop d'onglets : ils cèdent, jamais les boutons de la fenêtre.
    {
      const kept = new Set((await tabs()).map((t) => t.id));
      const back = (await active()).id;
      for (let i = 0; i < 14; i++) {
        await chrome.locator('header button[aria-label="Nouvel onglet"]').click();
        await until(async () => (await tabs()).length === kept.size + i + 1);
      }
      await sleep(400);
      const bar = await chrome.evaluate(() => {
        const box = (e) => { const r = e.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) }; };
        const head = document.querySelector("header");
        const row = head.querySelector("[class*=TabStrip]");
        const list = row.querySelector("[class*=list]");
        const all = [...list.children];
        return { inner: innerWidth, controls: box(head.lastElementChild), drag: box(head.querySelector("[data-tauri-drag-region]")), row: box(row), list: box(list), last: box(all.at(-1)), min: Math.min(...all.map((e) => box(e).width)), rolls: list.scrollWidth > list.clientWidth };
      });
      await shot("4-pleine");
      const d = JSON.stringify(bar);
      check("quinze onglets : les boutons de la fenêtre restent à droite", bar.controls.right === bar.inner && bar.controls.width === 120, d);
      check("la rangée s'arrête avant, avec de quoi déplacer la fenêtre", bar.row.right <= bar.drag.left && bar.drag.width >= 32 && bar.drag.right <= bar.controls.left, d);
      check("les onglets restent lisibles et la rangée défile", bar.rolls && bar.min >= 96, d);
      check("l'onglet qu'on vient d'ouvrir est sous les yeux", bar.last.right <= bar.list.right + 1, d);
      const rolled = () => chrome.evaluate(() => document.querySelector("header [class*=TabStrip] [class*=list]").scrollLeft);
      const far = await rolled();
      await chrome.mouse.move((bar.list.left + bar.list.right) / 2, 16);
      await chrome.mouse.wheel(0, -300);
      check("la molette fait défiler la rangée", !!(await until(async () => (await rolled()) < far)), `${far} -> ${await rolled()}`);
      for (const t of await tabs()) if (!kept.has(t.id)) await invoke(chrome, "preview_tab_close", { label, id: t.id });
      await invoke(chrome, "preview_tab_select", { label, id: back });
      await until(async () => (await tabs()).length === kept.size);
    }

    // ── L'icône de la maison.
    await invoke(page, "plugin:window|minimize").catch(() => {});
    await chrome.getByRole("button", { name: "Revenir au projet dans Better Vibes" }).click();
    check("l'icône ramène la fenêtre du projet, sans en ouvrir une autre", (await until(async () => !(await invoke(page, "plugin:window|is_minimized")))) && (await Promise.all(pagesOf(b).map(windowOf))).filter((l) => /^(project|launcher)/.test(l)).length === 1, (await Promise.all(pagesOf(b).map(windowOf))).join());

    // ── 4. L'appareil, pour l'humain.
    await goTo("/appareil");
    const dev = await tab("/appareil");
    const reads = (re) => until(async () => re.test(await dev.locator("#p").innerText()), 8000);
    await chrome.locator('select[aria-label^="Voir la page"]').selectOption("iphone");
    check("l'humain voit la page comme sur un iPhone", await reads(/^390\|844\|3\|5\|true\|iphone$/), await dev.locator("#p").innerText());
    await sleep(500);
    await shot("2-iphone");
    fs.writeFileSync(path.join(SHOTS, "tabs-3-iphone-page.png"), await dev.screenshot().catch(() => Buffer.alloc(0)));
    await chrome.locator('select[aria-label^="Voir la page"]').selectOption("android");
    check("ou sur un Android", await reads(/^360\|800\|3\|5\|true\|android$/), await dev.locator("#p").innerText());
    await chrome.locator('select[aria-label^="Voir la page"]').selectOption("");
    check("et revient à l'ordinateur", await reads(/\|1(\.\d+)?\|0\|false\|autre$/), await dev.locator("#p").innerText());
    await chrome.locator('select[aria-label^="Voir la page"]').selectOption("iphone");
    await reads(/iphone$/);

    // ── Les outils des agents.
    const box = page.locator('[contenteditable="true"]').first();
    if (!(await box.count())) await page.getByText("Essai", { exact: true }).first().click();
    await box.click();
    await page.keyboard.type("Réponds seulement « reçu », sans utiliser aucun outil.");
    await page.keyboard.press("Enter");
    const mcp = await until(() => fs.readFileSync(URL_FILE, "utf8"), 90_000, 1000);
    if (!mcp) throw new Error("pas d'outils");
    const tool = async (name, args = {}) => {
      const t = Date.now();
      const res = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const j = await res.json();
      const parts = j.result?.content ?? [];
      return { ms: Date.now() - t, text: j.error?.message ?? parts.filter((c) => c.type === "text").map((c) => c.text).join("\n"), bad: !!j.error || !!j.result?.isError, image: parts.find((c) => c.type === "image")?.data };
    };
    const open = (p, more = {}) => tool("browser_open", { url: A + p, ...more });
    const click = (target) => tool("browser_act", { action: "click", target });
    const type = (target, text) => tool("browser_act", { action: "type", target, text });

    // ── 2. Plus de faux succès.
    await open("/fichier");
    let r = await type("Pièce jointe", "C:\\facture.pdf");
    check("un champ de fichier : refusé, et dit", r.bad && /fichier/i.test(r.text), r.text);
    r = await tool("browser_read");
    check("et rien n'est tapé à côté", !/facture\.pdf/.test(r.text), r.text);
    r = await type("Figé", "autre");
    check("un champ en lecture seule aussi", r.bad, r.text);
    r = await type("Date", "2026-03-14");
    check("une date se remplit vraiment", !r.bad && /2026-03-14/.test((await tool("browser_read")).text), r.text);
    r = await open("/paiement");
    check("les cadres d'un autre site sont annoncés", /2 cadre/.test(r.text) && /Carte bancaire/.test(r.text) && r.text.includes("/captcha") , r.text);
    check("ceux du même site sont lus", /Page B/.test(r.text), r.text);
    await open("/calme");
    r = await open("/vide");
    check("une adresse qui ne rend rien se dit", r.bad && /204/.test(r.text) && /toujours l'ancienne/.test(r.text), r.text);
    r = await open("/telecharge");
    check("un téléchargement aussi", r.bad && /fichier à télécharger/.test(r.text), r.text);
    r = await open("/muet");
    check("un serveur muet aussi, sans attendre sans fin", r.bad && r.ms < 30_000, `${r.ms} ms ${r.text}`);

    // ── 3. La vitesse, et ce qui a changé.
    const times = {};
    for (const p of ["/calme", "/animee"]) {
      await open(p);
      const all = [];
      for (let i = 0; i < 5; i++) all.push((r = await click("Ajouter")).ms);
      times[p] = all.sort((x, y) => x - y)[2];
      check(`un clic rend ce qui a changé (${p})`, !r.bad && /ajouté/.test(r.text) && !/Autre texte/.test(r.text), r.text);
    }
    console.log(`     clic médian : ${times["/calme"]} ms au calme, ${times["/animee"]} ms avec des animations`);
    check("un clic reste rapide quand la page est animée", times["/animee"] < 1200, JSON.stringify(times));
    await open("/differee");
    r = await click("Charger");
    check("une réponse du serveur est attendue", /arrivé/.test(r.text), `${r.ms} ms ${r.text}`);

    // ── 4. Les appareils, pour l'agent.
    r = await open("/appareil", { device: "iphone" });
    check("l'agent est sur un iPhone", /390\|844\|3\|5\|true\|iphone/.test(r.text), r.text);
    r = await click("Toucher");
    check("ses clics sont des doigts", /doigt/.test(r.text) && /touché/.test(r.text), r.text);
    r = await tool("browser_screenshot");
    const png = Buffer.from(r.image ?? "", "base64");
    check("la capture a la taille du téléphone", png.length > 0 && png.readUInt32BE(16) === 390 && png.readUInt32BE(20) === 844, png.length && `${png.readUInt32BE(16)}×${png.readUInt32BE(20)}`);
    fs.writeFileSync(path.join(SHOTS, "tabs-4-agent-iphone.png"), png);
    await open("/calme");
    r = await tool("browser_screenshot");
    const small = Buffer.from(r.image ?? "", "base64");
    check("même quand la page n'est pas faite pour", small.length > 0 && small.readUInt32BE(16) === 390, small.length && small.readUInt32BE(16));
    r = await open("/appareil", { device: "android" });
    check("puis sur un Android", /360\|800\|3\|5\|true\|android/.test(r.text), r.text);
    r = await open("/appareil", { device: "ordinateur" });
    check("puis sur un ordinateur", /1280\|800\|1\|0\|false\|autre/.test(r.text), r.text);

    // ── Fermer, rouvrir.
    const old = await tabs();
    const urls = old.map((t) => t.url);
    await invoke(chrome, "preview_tab_select", { label, id: old[1].id });
    await sleep(600);
    await chrome.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:window|close")).catch(() => {});
    await until(async () => { for (const p of pagesOf(b)) if (/^preview/.test(await viewOf(p))) return false; return true; });
    await sleep(1200);
    const hits = seen.length;
    await invoke(page, "open_preview", { url: urls[1], title: "Essai", projectId: PID });
    chrome = await bar();
    check("les onglets reviennent, dans l'ordre", await until(async () => JSON.stringify((await tabs()).map((t) => t.url)) === JSON.stringify(urls)), JSON.stringify([urls, await tabs()]));
    check("sur celui qu'on demande", (await active()).url === urls[1], JSON.stringify(await active()));
    await sleep(1500);
    check("sans recharger ceux qu'on ne regarde pas", seen.length - hits <= 2, seen.slice(hits).join());
    const phone = (await tabs()).find((t) => t.device === "iphone");
    await invoke(chrome, "preview_tab_select", { label, id: phone.id });
    // La page de l'agent, sur ordinateur, est à la même adresse.
    check("un onglet se réveille, avec son appareil", await until(async () => /iphone/.test(await raw("/appareil", "document.getElementById('p').textContent"))), await raw("/appareil", "document.body.innerText"));
    await sleep(500);
    await shot("5-rouvert");

    check("l'application est toujours là, en deux processus", Number(ps(`(Get-Process better-vibes | Where-Object { $_.Path -eq '${EXE}' }).Count`)) === 2);
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "tabs-echec.png") }).catch(() => {});
    await chrome?.screenshot({ path: path.join(SHOTS, "tabs-echec-barre.png") }).catch(() => {});
  } finally {
    sweep();
    site.closeAllConnections();
    site.close();
    await sleep(1500);
    fs.rmSync(URL_FILE, { force: true });
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
