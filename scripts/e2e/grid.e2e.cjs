// La grille montre le travail des tâches de process : sur la carte de la tâche,
// et sur celle de la conversation dont l'agent l'a lancée.
//
//   PW=<chemin de playwright-core> node scripts/e2e/grid.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Aucun message ne part à un
// agent : l'étape prépare un worktree par une commande lente, qui échoue.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve(process.env.BV_SHOTS || "mobile/scratch/shots");
const ID = process.env.BV_E2E_ID || "dev.bettervibes.e2e";
const CONFIG = path.join(process.env.APPDATA, ID);
const LOCAL = path.join(process.env.LOCALAPPDATA, ID);
const PID = "grid-project";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + String(d).slice(0, 600)}`);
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
/** Seulement l'exécutable de l'essai, par son chemin entier : jamais l'app installée. */
function sweep() {
  try {
    execFileSync("powershell", ["-NoProfile", "-Command", `Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force`], { stdio: "ignore" });
  } catch {}
}
const invoke = (p, cmd, args = {}) => p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
const PORTS = { client: 9373, service: 9374 };
const windowOf = (port, start) =>
  until(async () => {
    const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)).startsWith(start)) return p;
  }, 40_000, 700);

const PROCESS = `format: 1
id: essai
name: Essai
trigger:
  from: [human, agent]
  inputs:
    name: { required: true }
  task: "{name}"
models: { modele: haiku }
steps:
  - id: lent
    name: Préparer
    model: modele
    worktree:
      setup: [node lent.cjs]
    instructions: rien.md
`;

(async () => {
  sweep();
  await sleep(1500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const PROJECT = path.join(os.tmpdir(), `bv-grid-${Date.now().toString(36)}`);
  const put = (p, v) => {
    fs.mkdirSync(path.dirname(path.join(PROJECT, p)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, p), v);
  };
  put(".claude/settings.local.json", JSON.stringify({ permissions: { defaultMode: "default" } }));
  const conv = (id, title, kind = "") => ({ id, title, pane: id, pending: false, color: "", kind, doc: "", parent: "", keep: false });
  put(".better-vibes/conversations.json", JSON.stringify([conv("clance", "Celle qui lance"), conv("cautre", "Une autre"), conv("cnotes", "Notes", "notes")]));
  put("main/.better-vibes/process/essai/rien.md", "Ne fais rien.");
  put("main/lent.cjs", "setTimeout(() => process.exit(1), 20000);");
  // Le dossier par défaut (`processesDir`).
  put("main/.better-vibes/process/essai/process.yaml", PROCESS);
  const git = (...a) => execFileSync("git", ["-C", path.join(PROJECT, "main"), "-c", "user.name=Essai", "-c", "user.email=essai@example.com", ...a], { stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "essai");
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({ projects: [{ id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] })
  );
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", locale: "fr" }));

  let page;
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORTS.client}`, BV_SERVICE_DEBUG_PORT: String(PORTS.service) },
    });
    page = await windowOf(PORTS.client, "launcher");
    const svc = await windowOf(PORTS.service, "service");
    check("la fenêtre et le service sont là", !!page && !!svc);
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      localStorage.setItem("conv:view", "grid");
      location.reload();
    }, PID);
    const card = (title) => page.locator('[role="button"][title]').filter({ hasText: title }).first();
    const has = async (title, word) => (await card(title).innerText()).includes(word);
    const spins = (title) => card(title).locator("svg.lucide-loader-circle").count();
    check("la grille est là", await until(async () => (await card("Celle qui lance").count()) === 1, 30_000));
    check("rien ne tourne au départ", await until(async () => (await spins("Celle qui lance")) === 0, 30_000));

    const said = await invoke(svc, "process_act", { projectId: PID, body: { to: "agent", conversation: "clance", action: "start", process: "essai", inputs: { name: "lanterne" } } });
    const id = /task: ([^\]]+)/.exec(said.text)?.[1];
    check("l'agent lance la tâche", !!id, said.text);
    check("la conversation qui l'a lancée tourne", await until(async () => (await spins("Celle qui lance")) === 1 && (await has("Celle qui lance", "Process au travail")), 8000), await card("Celle qui lance").innerText());
    check("pas l'autre", (await spins("Une autre")) === 0);

    // La tâche en onglet : par la vue Process, comme l'humain.
    await page.getByRole("radio", { name: /^Process/ }).click();
    await page.getByRole("button", { name: new RegExp(`Essai · ${id}`) }).click();
    await page.keyboard.press("Escape");
    const task = `Essai · ${id}`;
    check("la carte de la tâche tourne aussi", await until(async () => (await spins(task)) === 1, 8000));
    await page.mouse.move(2, 400);
    await page.screenshot({ path: path.join(SHOTS, "grille-process-travaille.png") });

    check("bloquée, elle attend l'humain, sans tourner", await until(async () => (await spins(task)) === 0 && (await has(task, "Attend votre réponse")), 40_000), await card(task).innerText());
    check("et la conversation ne tourne plus", (await spins("Celle qui lance")) === 0);
    await page.screenshot({ path: path.join(SHOTS, "grille-process-attend.png") });

    await card(task).click();
    await page.getByRole("button", { name: "Arrêter", exact: true }).first().click();
    await page.getByRole("button", { name: "Vraiment arrêter ?" }).click();
    await page.keyboard.press("Escape");
    check("finie, plus rien", await until(async () => (await spins(task)) === 0 && !(await has(task, "Attend votre réponse")), 8000), await card(task).innerText());
    await page.screenshot({ path: path.join(SHOTS, "grille-process-finie.png") });
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "grid-echec.png") }).catch(() => {});
  } finally {
    sweep();
    await sleep(1500);
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
