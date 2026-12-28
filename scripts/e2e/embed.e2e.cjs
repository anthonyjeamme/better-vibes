// Les pages vivantes posées dans un fil, de bout en bout : un projet jetable,
// ses serveurs arrêtés, un message d'agent qui montre des pages.
//
//   PW=<chemin de playwright-core> node scripts/e2e/embed.e2e.cjs [--agent]
//
// après le build d'essai (voir desktop.e2e.mjs). `--agent` fait tourner un vrai
// tour (`BV_SCALE=2` : un écran à 200 %) : l'agent doit trouver seul comment montrer une page. Sans Supabase, donc
// sans le téléphone.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve(process.env.BV_SHOTS || "mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const LOCAL = path.join(process.env.LOCALAPPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + String(d).slice(0, 500)}`);
};
async function until(fn, ms = 20_000, step = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}
/** Seulement l'exécutable de l'essai, par son chemin entier : jamais l'app installée. */
function sweep() {
  try {
    execSync(
      `powershell -NoProfile -Command "Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force"`,
      { stdio: "ignore" }
    );
  } catch {}
}
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
const invoke = (p, cmd, args = {}) =>
  p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);

const PAGE = `
import { createServer } from "node:http";
import { basename } from "node:path";
const port = Number(process.argv[2]);
createServer((q, r) => {
  r.setHeader("content-type", "text/html; charset=utf-8");
  r.end(\`<!doctype html><meta name=viewport content="width=device-width"><style>body{font:16px sans-serif;margin:20px}h1{color:#2a6}</style>
<h1 id=where>\${basename(process.cwd())} \${q.url}</h1><p id=w></p><input id=i><button id=b>0</button><pre id=said>…</pre>
<script>w.textContent = innerWidth + " px"; b.onclick = () => b.textContent = +b.textContent + 1;
(async () => {
  const out = [];
  const engine = window.__TAURI_INTERNALS__;
  if (engine?.invoke) out.push("invoke " + (await Promise.race([engine.invoke("service_stop", { projectId: "embed-project", serviceId: "api" }).then(() => "accepté", () => "refusé"), new Promise((r) => setTimeout(r, 3000, "muet"))])));
  else out.push("sans moteur");
  if (engine) out.push("(" + Object.keys(engine) + ")");
  try { out.push("parent " + parent.document.title) } catch { out.push("parent refusé") }
  try { const r = await fetch("http://ipc.localhost/service_stop", { method: "POST", signal: AbortSignal.timeout(4000), headers: { "content-type": "application/json", "Tauri-Callback": "1", "Tauri-Error": "2" }, body: '{"projectId":"embed-project","serviceId":"api"}' }); out.push("ipc " + r.status) } catch { out.push("ipc refusé") }
  said.textContent = out.join(" | ");
})();
</script>\`);
}).listen(port, process.argv[3] || "localhost", () => console.log("http://localhost:" + port));
`;
const PROCESS = `
format: 1
id: demo
name: Démo
trigger: { from: [human], inputs: {}, task: "demo" }
models: { m: { model: "claude:default" } }
steps:
  - id: faire
    name: Faire
    model: m
    worktree: { folder: "worktrees/b", branch: b, from: master, server: "node server.mjs {free-port}" }
    instructions: ./faire.md
    gate: { type: human, question: "Bon ?", answers: { oui: { goto: end } } }
`;
const block = (o) => "```embed\n" + (typeof o === "string" ? o : JSON.stringify(o)) + "\n```\n";

(async () => {
  sweep();
  await sleep(1500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const PROJECT = path.join(os.tmpdir(), `bv-embed-${Date.now().toString(36)}`);
  const at = (...p) => path.join(PROJECT, ...p);
  const put = (p, text) => {
    fs.mkdirSync(path.dirname(at(p)), { recursive: true });
    fs.writeFileSync(at(p), typeof text === "string" ? text : JSON.stringify(text));
  };
  put(".claude/settings.local.json", { permissions: { defaultMode: "default" } });
  put("server.mjs", PAGE);
  put("casse.mjs", "console.log('boum');process.exit(3)");
  execSync('git init -q -b master && git add server.mjs && git -c user.name=e -c user.email=e@e commit -q -m un && git worktree add -q -b b worktrees/b', { cwd: PROJECT });
  put(".better-vibes/services.json", {
    services: [
      { id: "web", name: "Le site", dir: "", command: "node server.mjs 4310", port: 4310, kind: "service", locks: [] },
      { id: "api", name: "L'API", dir: "", command: "node server.mjs 4311", port: 4311, kind: "service", locks: [] },
      { id: "casse", name: "Le cassé", dir: "", command: "node casse.mjs", port: 4313, kind: "service", locks: [] },
    ],
  });
  put(".better-vibes/workspace.yaml", 'paths: { main: "." }\n');
  put(".better-vibes/runs/demo/state.json", {
    format: 1, id: "demo", process: "demo", title: "Démo", created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z",
    inputs: {}, dir: "x", files: { "process.yaml": PROCESS, "./faire.md": "rien" }, step: "faire", phase: "gate", fails: {}, talks: [],
    worktree: { folder: "worktrees/b", branch: "b", ready: true, port: 43816, server: "run-1" },
  });
  const CONV = "cembedessai";
  put(".better-vibes/conversations.json", [{ id: CONV, title: "Pages", pane: CONV, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }]);
  put(`.better-vibes/logs/transcript-${CONV}.json`, [
    { kind: "user", text: "Montre-moi les pages." },
    {
      kind: "agent",
      text: [
        "Voilà.\n",
        block({ title: "Tarifs mobile", path: "/tarifs", width: 390, needs: ["web", "api"] }),
        block({ title: "Worktree", path: "/wt", width: 1280, needs: [{ name: "Site du worktree", command: "node server.mjs 4312", dir: "worktrees/b", port: 4312 }] }),
        block({ title: "Cassée", needs: ["casse"] }),
        block({ title: "Tâche", path: "/tache", needs: [{ process: "demo" }] }),
        block({ title: "Inconnue", needs: ["nexistepas"] }),
        block({ title: "Port seul", url: "http://localhost:4319/x" }),
        block('{"title": "coupé'),
        "Fin.",
      ].join("\n"),
    },
  ]);
  const PID = "embed-project";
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
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=9351${process.env.BV_SCALE ? ` --force-device-scale-factor=${process.env.BV_SCALE}` : ""}`, BV_SERVICE_DEBUG_PORT: "9360" },
    });
    const b = await until(() => chromium.connectOverCDP("http://127.0.0.1:9351"), 40_000, 1000);
    const find = async (l) => {
      for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)).startsWith(l)) return p;
    };
    page = await until(() => find("launcher"), 20_000);
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);
    const keep = page.getByText("Qu'il demande");
    await until(async () => (await keep.count()) > 0, 5000);
    if (await keep.count()) await keep.first().click();

    const card = (title) => page.locator("[class*=Embed]", { has: page.locator("header b", { hasText: title }) }).first();
    const text = (title) => card(title).innerText();
    const start = async (title) => {
      await card(title).scrollIntoViewIfNeeded();
      await card(title).getByRole("button", { name: /Lancer|Start/ }).click();
    };
    const frame = async (title) => {
      const el = await until(async () => (await card(title).locator("iframe").elementHandle({ timeout: 500 })), 30_000);
      return el?.contentFrame();
    };

    const drawn = await until(async () => (await page.locator("[class*=Embed] header").count()) >= 6, 60_000);
    if (!drawn) {
      // La grille d'abord : on ouvre la conversation.
      await page.getByText("Pages", { exact: true }).first().click();
      await until(async () => (await page.locator("[class*=Embed] header").count()) >= 6, 20_000);
    }

    // À 200 %, la fenêtre d'origine ne laisse pas la place de cliquer dans une page.
    if (process.env.BV_SCALE) await invoke(page, "plugin:window|toggle_maximize", { label: await labelOf(page) });

    // ── Arrêté : on le dit, on ne montre rien.
    await card("Tarifs mobile").scrollIntoViewIfNeeded();
    const off = await until(async () => /Le site.*arrêté[\s\S]*L'API.*arrêté/.test(await text("Tarifs mobile")) && text("Tarifs mobile"));
    check("deux serveurs arrêtés : chacun est nommé, avec sa commande", !!off && off.includes("node server.mjs 4310"), await text("Tarifs mobile").catch(String));
    check("et aucune page cassée", (await card("Tarifs mobile").locator("iframe").count()) === 0);
    await page.screenshot({ path: path.join(SHOTS, "embed-1-arrete.png") });

    // ── Un clic.
    await start("Tarifs mobile");
    let f = await frame("Tarifs mobile");
    check("un clic lance les deux, la page s'affiche", !!f && /\/tarifs/.test(await f.locator("#where").innerText()));
    check("à la largeur demandée", f && (await f.locator("#w").innerText()) === "390 px", f && (await f.locator("#w").innerText()));
    const said = f && (await until(async () => { const t = await f.locator("#said").innerText(); return t !== "…" && t; }));
    check("la page n'atteint ni l'app ni son moteur", /^(sans moteur|invoke refusé)( \| \(.*\))? \| parent refusé \| ipc (refusé|4\d\d|5\d\d)$/.test(said || ""), said);
    // Tauri laisse sans réponse un appel sans sa clé : ce qui compte est qu'il n'ait rien fait.
    const alive = (await invoke(page, "embed_state", { projectId: PID, needs: [{ service: "api" }] }))[0];
    check("et l'arrêt qu'elle a demandé n'a pas eu lieu", alive.state === "ready" && !alive.foreign, JSON.stringify(alive));
    await f.locator("#i").fill("gardé");
    await f.locator("#b").click();

    // ── Plein écran, sans recharger.
    await card("Tarifs mobile").locator('button[title*="Plein"], button[title*="Full"]').click();
    const big = await card("Tarifs mobile").boundingBox();
    const win = await page.evaluate(() => [innerWidth, innerHeight]);
    check("plein écran : toute la fenêtre", big && Math.abs(big.width - win[0]) < 2 && Math.abs(big.height - win[1]) < 2, JSON.stringify([big, win]));
    check("sans recharger : ce qu'on y a tapé est là", (await f.locator("#i").inputValue()) === "gardé" && (await f.locator("#b").innerText()) === "1");
    await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, "embed-2-plein.png") });
    await card("Tarifs mobile").locator('button[title*="Revenir"], button[title*="Back"]').click();
    check("revenue dans le fil, toujours pareille", (await f.locator("#i").inputValue()) === "gardé" && (await card("Tarifs mobile").boundingBox()).width < win[0]);
    await page.screenshot({ path: path.join(SHOTS, "embed-3-fil.png") });
    await card("Tarifs mobile").locator('button[title*="Recharger"], button[title*="Reload"]').click();
    f = await frame("Tarifs mobile");
    check("recharger repart de zéro", await until(async () => (await f.locator("#i").inputValue()) === ""));

    // ── Le navigateur intégré.
    await card("Tarifs mobile").locator('button[title*="intégré"], button[title*="integrated"]').click();
    const tabs = await until(async () => {
      for (const p of b.contexts().flatMap((c) => c.pages())) {
        const l = await labelOf(p);
        const t = l.startsWith("preview") && (await invoke(p, "preview_tabs", { label: l.replace(/-chrome$/, "") }).catch(() => null));
        if (Array.isArray(t) && t.length) return t;
      }
    });
    check("s'ouvre dans le navigateur intégré", JSON.stringify(tabs ?? "").includes("http://localhost:4310/tarifs"), JSON.stringify(tabs));

    // ── Un worktree.
    await start("Worktree");
    f = await frame("Worktree");
    check("le serveur d'un worktree : lancé dans son dossier", !!f && (await f.locator("#where").innerText()) === "b /wt", f && (await f.locator("#where").innerText()));
    check("plus large que la colonne : réduite, pas coupée", f && (await f.locator("#w").innerText()) === "1280 px" && (await card("Worktree").locator("iframe").boundingBox()).width <= (await card("Worktree").boundingBox()).width + 1);
    // À la souris, aux coordonnées de l'écran : Playwright vise mal dans un cadre réduit.
    const box = await card("Worktree").locator("iframe").boundingBox();
    const btn = await f.evaluate(() => { const r = document.getElementById("b").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
    await page.mouse.click(box.x + (btn[0] * box.width) / 1280, box.y + (btn[1] * box.width) / 1280);
    check("un clic dans la page réduite tombe juste", await until(async () => (await f.locator("#b").innerText()) === "1", 4000));
    const runs = await invoke(page, "runs_list", { projectId: PID });
    check("et visible comme toute commande lancée", runs.some((r) => r.name === "Site du worktree" && r.running), JSON.stringify(runs));
    await page.screenshot({ path: path.join(SHOTS, "embed-4-worktree.png") });

    // ── Une tâche de process : son serveur est mort avec l'app d'avant.
    await start("Tâche");
    f = await frame("Tâche");
    check("le serveur d'une tâche de process repart", !!f && (await f.locator("#where").innerText()) === "b /tache");

    // ── Ce qui ne peut pas marcher le dit.
    await start("Cassée");
    check("un lancement raté : son code et sa sortie", await until(async () => /code 3[\s\S]*boum/.test(await text("Cassée"))), JSON.stringify([await text("Cassée"), await invoke(page, "embed_state", { projectId: PID, needs: [{ service: "casse" }] }), await invoke(page, "service_logs", { projectId: PID, serviceId: "casse" })]));
    await card("Inconnue").scrollIntoViewIfNeeded();
    check("un service inconnu, sans bouton", await until(async () => /nexistepas.*déclaré/.test(await text("Inconnue"))) && (await card("Inconnue").getByRole("button", { name: /Lancer|Start/ }).count()) === 0, await text("Inconnue"));
    await card("Port seul").scrollIntoViewIfNeeded();
    check("un port seul et muet, sans bouton", await until(async () => /localhost:4319.*arrêté/.test(await text("Port seul"))) && (await card("Port seul").getByRole("button", { name: /Lancer|Start/ }).count()) === 0, await text("Port seul"));
    check("un bloc coupé le dit", (await page.getByText(/JSON valide|valid JSON/).count()) === 1);
    await page.screenshot({ path: path.join(SHOTS, "embed-5-erreurs.png") });

    // ── Il tombe pendant qu'on regarde.
    await invoke(page, "service_stop", { projectId: PID, serviceId: "api" });
    await card("Tarifs mobile").scrollIntoViewIfNeeded();
    check("un serveur tombe : la page le dit", await until(async () => /L'API.*arrêté/.test(await text("Tarifs mobile")), 25_000), await text("Tarifs mobile"));

    // ── Ce que le poste dirait au téléphone.
    const ask = (needs) => invoke(page, "embed_state", { projectId: PID, needs, lan: true });
    check("téléphone : un serveur sur localhost n'a pas d'adresse réseau", (await ask([{ service: "web" }]))[0].lan === null);
    const open = spawn(process.execPath, [at("server.mjs"), "4314", "0.0.0.0"], { cwd: PROJECT, stdio: "ignore" });
    const seen = await until(async () => { const [s] = await ask([{ port: 4314 }]); return s.state === "ready" && s; });
    check("téléphone : ouvert sur le réseau, il en a une ; pas lancé par nous, c'est dit", /^http:\/\/\d+\.\d+\.\d+\.\d+:4314$/.test(seen?.lan ?? "") && seen.foreign, JSON.stringify(seen));
    open.kill();

    if (process.argv.includes("--agent")) {
      const box = page.locator('[contenteditable="true"]').first();
      await box.click();
      await page.keyboard.type("Montre-moi en direct la page /bonjour du service web, en largeur de téléphone. Pas de capture, ne lance rien, n'utilise aucun outil.");
      await page.keyboard.press("Enter");
      const live = await until(async () => {
        for (const el of await page.locator("iframe").elementHandles()) {
          const g = await el.contentFrame();
          if (g?.url() === "http://localhost:4310/bonjour") return g;
        }
      }, 240_000, 1500);
      check("un vrai agent pose la page tout seul", !!live && /\/bonjour/.test(await live.locator("#where").innerText()));
      await page.screenshot({ path: path.join(SHOTS, "embed-6-agent.png") });
    }
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "embed-echec.png") }).catch(() => {});
  } finally {
    // Par la fermeture de l'app : c'est elle qui tient les serveurs lancés.
    sweep();
    await sleep(1500);
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
