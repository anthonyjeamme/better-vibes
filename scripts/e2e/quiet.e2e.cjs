// Ce qui se passe en fond ne s'empile pas parmi les conversations : un fichier
// ouvert depuis l'arbre, et les conversations qu'un agent autonome ouvre seul.
//
//   PW=<chemin de playwright-core> node scripts/e2e/quiet.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Aucun message ne part à un
// agent : le registre des agents autonomes est écrit d'avance.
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
const PID = "quiet-project";
const PORTS = { client: 9375, service: 9376 };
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
const windowOf = (port, start) =>
  until(async () => {
    const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)).startsWith(start)) return p;
  }, 40_000, 700);

const conv = (id, title) => ({ id, title, pane: id, pending: false, color: "", kind: "", doc: "", parent: "", keep: false });
const AGENTS = ["amycrdqf87doo", "amyctjo7wipfm"];
const STUCK = "amyabc12345ef";
const member = (state, asked = false) => ({
  project: PID, agent: "taches", name: "Agent tâches", title: "Messagerie", model: "", tools: ["Read"], servers: [],
  parent: null, state, cuts: 0, started: Date.now(), notBefore: 0, asked, first: "", mail: [],
});

(async () => {
  sweep();
  await sleep(1500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const PROJECT = path.join(os.tmpdir(), `bv-quiet-${Date.now().toString(36)}`);
  const put = (p, v) => {
    fs.mkdirSync(path.dirname(path.join(PROJECT, p)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, p), v);
  };
  const LIST = ".better-vibes/conversations.json";
  const saved = () => JSON.parse(fs.readFileSync(path.join(PROJECT, LIST), "utf8"));
  put(LIST, JSON.stringify([conv("cun", "Refonte du menu"), conv("cdeux", "Page Tarifs")]));
  for (const f of ["alpha.md", "beta.md", "gamma.md"]) put(f, `# ${f}\n\nUn fichier du projet.\n`);
  fs.writeFileSync(path.join(CONFIG, "crew.json"), JSON.stringify({
    [AGENTS[0]]: member("done"),
    // Au travail : il attend une sous-conversation qui ne viendra pas.
    [AGENTS[1]]: member("waiting"),
    // Coupé deux fois : Better Vibes demande à l'humain quoi faire, plus tard.
    [STUCK]: { ...member("cut"), title: "Agent bloqué", cuts: 2, notBefore: Date.now() + 45_000 },
  }));
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({ projects: [{ id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] })
  );
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", locale: "fr" }));

  let page;
  const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORTS.client}`, BV_SERVICE_DEBUG_PORT: String(PORTS.service) },
    });
    page = await windowOf(PORTS.client, "launcher");
    page.setDefaultTimeout(8000);
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    const open = async (view) => {
      await page.evaluate(([id, v]) => {
        history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
        localStorage.setItem("conv:view", v);
        localStorage.setItem(`sidebar:files:${id}`, "1");
        location.reload();
      }, [PID, view]);
      await sleep(1500);
    };
    await open("grid");
    const cards = page.locator('[role="button"][title]');
    check("deux cartes au départ", await until(async () => (await cards.count()) === 2, 30_000), await cards.count());
    // « Qu'il demande » : la question du premier lancement, si elle se pose.
    const keep = page.getByText("Qu'il demande");
    if (await until(async () => (await keep.count()) > 0, 3000)) await keep.first().click();

    // L'écran au repos, souris à l'écart : après les fichiers, il doit être le même.
    const rest = async () => {
      await page.mouse.move(2, 400);
      await sleep(600);
      return page.screenshot();
    };
    await sleep(3000);
    const before = await rest();
    for (const f of ["alpha.md", "beta.md", "gamma.md"]) {
      await page.locator('[class*="FileTree"]').getByText(f, { exact: true }).click();
      check(`${f} s'ouvre`, await until(async () => (await page.getByRole("dialog").getByText("Un fichier du projet.").locator("visible=true").count()) > 0, 8000));
      check("… sans icône à côté de son nom", (await page.getByRole("dialog").locator('[class*="sheetHead"] svg.lucide-file-text').count()) === 0);
      if (f === "gamma.md") await shot("fichier-ouvert");
      await page.keyboard.press("Escape");
      await sleep(400);
    }
    const after = await rest();
    fs.writeFileSync(path.join(SHOTS, "fichier-ferme.png"), after);
    check("refermés, l'écran est le même qu'avant, au pixel près", before.equals(after));
    // Deux mentions : ce que `crew.ts` fait pour chacune.
    for (const a of AGENTS) {
      await invoke(page, "conversation_create", { projectId: PID, id: a, title: "Messagerie", after: null, pane: null, pending: false });
      await page.evaluate((projectId) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "conversations://changed", payload: { projectId } }), PID);
    }
    await sleep(2500);
    await page.mouse.move(2, 400);
    await shot("grille");
    check("trois fichiers et deux mentions : toujours deux cartes", (await cards.count()) === 2, await cards.allInnerTexts());
    check("aucun fichier parmi les conversations du projet", saved().every((c) => c.kind !== "doc"), JSON.stringify(saved()));

    const status = page.getByRole("button", { name: /^Agents autonomes/ });
    check("un seul indicateur, qui dit combien travaillent", (await status.count()) === 1 && (await status.getAttribute("title")) === "Agents autonomes : 1 au travail");
    await status.click();
    const entry = page.getByText(/^Messagerie · /);
    check("il s'ouvre sur les deux conversations", await until(async () => (await entry.count()) === 2, 3000));
    await shot("indicateur");
    await entry.first().click();
    const sheet = page.getByRole("dialog");
    check("l'une s'ouvre", await until(async () => (await sheet.getByText("Messagerie").locator("visible=true").count()) > 0, 5000));
    await page.keyboard.press("Escape");
    check("refermée, elle ne laisse pas de carte", await until(async () => (await sheet.locator("visible=true").count()) === 0 && (await cards.count()) === 2, 5000), await cards.allInnerTexts());

    // Une frappe puis Échap aussitôt : les derniers mots sont enregistrés.
    await page.locator('[class*="FileTree"]').getByText("alpha.md", { exact: true }).click();
    await sheet.getByTitle("Écrire").locator("visible=true").first().click();
    await sheet.locator('[contenteditable="true"]').locator("visible=true").first().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" Derniers mots.");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    check("fermer aussitôt n'efface pas ce qu'on vient d'écrire", await until(() => fs.readFileSync(path.join(PROJECT, "alpha.md"), "utf8").includes("Derniers mots."), 5000));

    check("un agent qui attend une réponse, lui, a sa carte", await until(async () => (await cards.filter({ hasText: "Agent bloqué" }).count()) === 1, 60_000));
    await shot("attend");

    await open("columns");
    const tabs = page.locator('[class*="paneTabs"]');
    await until(async () => (await tabs.count()) > 0, 20_000);
    await sleep(1500);
    check("en colonnes non plus", !(await tabs.allInnerTexts()).join(" ").includes("Messagerie"), await tabs.allInnerTexts());
    await shot("colonnes");
    await status.click();
    await entry.first().click();
    check("et on peut l'y ouvrir", await until(async () => (await tabs.allInnerTexts()).join(" ").includes("Messagerie"), 5000), await tabs.allInnerTexts());
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await shot("quiet-echec").catch(() => {});
  } finally {
    sweep();
    await sleep(1500);
    fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
