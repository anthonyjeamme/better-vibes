// Une tâche de process lancée par l'assistant : elle se voit et prévient dans la
// fenêtre du projet, sans onglet et sans rien recharger.
//
//   PW=<chemin de playwright-core> node scripts/e2e/process.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Aucun agent ne tourne : le
// process d'essai commence par une porte. On lance par `process_act` depuis le
// service, l'appel même que fait `bridge.ts` pour `lancer_process`.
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
const PID = "process-project";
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
const PORTS = { client: 9371, service: 9372 };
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
steps:
  - id: choix
    name: Choisir
    model: none
    gate:
      type: human
      by: human
      question: "On garde ?"
      answers:
        oui: { goto: suite }
  - id: suite
    name: Confirmer
    model: none
    gate:
      type: human
      by: human
      question: "Vraiment ?"
      answers:
        fini: { goto: end }
`;

(async () => {
  sweep();
  await sleep(1500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const PROJECT = path.join(os.tmpdir(), `bv-process-${Date.now().toString(36)}`);
  const put = (p, v) => {
    fs.mkdirSync(path.dirname(path.join(PROJECT, p)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, p), v);
  };
  put(".claude/settings.local.json", JSON.stringify({ permissions: { defaultMode: "default" } }));
  // Un onglet de notes : rien qui réveille un agent.
  put(".better-vibes/conversations.json", JSON.stringify([{ id: "cnotes", title: "Notes", pane: "cnotes", pending: false, color: "", kind: "notes", doc: "", parent: "", keep: false }]));
  // Le dossier par défaut (`processesDir`).
  put("main/.better-vibes/process/essai/process.yaml", PROCESS);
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
    // Chaque note jouée passe par là : c'est ainsi qu'on entend la sonnerie.
    await page.addInitScript(() => {
      window.__notes = 0;
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (...a) { window.__notes++; return start.apply(this, a); };
    });
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);
    const icon = page.getByRole("radio", { name: /^Process/ });
    check("la bascule a sa vue Process", await until(async () => (await icon.count()) === 1, 30_000));
    await sleep(2500);
    const badge = async () => (await icon.innerText()).trim();
    const notes = () => page.evaluate(() => window.__notes);
    check("rien n'attend : pas de chiffre, pas de son", (await badge()) === "" && (await notes()) === 0, await badge());

    const act = (body) => invoke(svc, "process_act", { projectId: PID, body: { to: "voice", ...body } });
    const start = async (name) => /tache_id: ([^\]]+)/.exec((await act({ action: "start", process: "essai", inputs: { name } })).text)?.[1];
    const lantern = await start("lanterne");
    check("l'assistant lance la tâche", !!lantern);
    check("elle se compte, sans recharger", await until(async () => (await badge()) === "1", 8000), await badge());
    const rang = await until(async () => (await notes()) || null, 5000);
    check("et sonne, sans onglet", !!rang);
    const fan = await start("eventail");
    check("une deuxième aussi", (await until(async () => (await badge()) === "2", 8000)) && (await until(async () => (await notes()) > rang, 5000)), await badge());

    await icon.click();
    const row = (id) => page.getByRole("button", { name: new RegExp(`Essai · ${id}`) });
    const third = await start("theiere");
    check("la vue ouverte montre une tâche qui naît", await until(async () => (await row(third).count()) === 1, 8000));
    check("avec les deux autres", (await row(lantern).count()) === 1 && (await row(fan).count()) === 1);
    check("qui dit d'où elle vient, et qu'elle attend", /Lancée par l'assistant/.test(await row(third).innerText()) && /À vous/.test(await row(third).innerText()), await row(third).innerText());
    await page.screenshot({ path: path.join(SHOTS, "process-vue.png") });

    // La porte suivante est une autre question.
    const before = await notes();
    await page.evaluate(() => document.querySelector('[role="radio"]').click());
    const read = await act({ action: "read", task: fan });
    await act({ action: "answer", task: fan, gate: /porte: ([^\]]+)/.exec(read.text)?.[1], answer: "oui" });
    check("la porte suivante sonne à son tour", await until(async () => (await notes()) > before, 6000));

    await icon.click();
    await row(lantern).click();
    check("un clic ouvre la tâche, avec sa question", await until(async () => (await page.getByText("On garde ?").count()) > 0));
    await page.screenshot({ path: path.join(SHOTS, "process-tache.png") });
    const calm = await notes();
    await page.getByRole("button", { name: "Arrêter", exact: true }).first().click();
    await page.getByRole("button", { name: "Vraiment arrêter ?" }).click();
    check("arrêtée, elle ne se compte plus", await until(async () => (await badge()) === "2"), await badge());
    check("et l'assistant le lit", await until(async () => /arrêtée/.test((await act({ action: "read", task: lantern })).text)));
    await sleep(1500);
    check("arrêter ne sonne pas", (await notes()) === calm);

    // Changer de vue ne resonne pas pour ce qui est déjà signalé.
    await page.getByRole("radio").nth(1).click();
    await sleep(2000);
    await page.getByRole("radio").nth(0).click();
    await sleep(2000);
    check("changer de vue ne resonne pas", (await notes()) === calm, `${calm} puis ${await notes()}`);
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "process-echec.png") }).catch(() => {});
  } finally {
    sweep();
    await sleep(1500);
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
