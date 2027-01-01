// La structure d'un projet : ses worktrees dans le panneau, puis « Ranger ce
// projet… », et ses services toujours là une fois le dépôt dans `main/`.
//
//   PW=<chemin de playwright-core> node scripts/e2e/structure.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Aucun agent ne tourne.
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
const PID = "structure-project";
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

(async () => {
  sweep();
  await sleep(1500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const BASE = fs.mkdtempSync(path.join(os.tmpdir(), "bv-structure-"));
  const PROJECT = path.join(BASE, "jeu");
  const put = (p, v) => {
    fs.mkdirSync(path.dirname(path.join(BASE, p)), { recursive: true });
    fs.writeFileSync(path.join(BASE, p), v);
  };
  const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=e", "-c", "user.email=e@e", ...args], { cwd: path.join(BASE, dir), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  put("jeu/a.txt", "a");
  put("jeu/.better-vibes/services.json", JSON.stringify({ services: [{ id: "web", name: "Serveur du jeu", dir: "", command: "node -e 0", port: null, description: "", kind: "service", locks: [] }] }));
  put("jeu/.better-vibes/.gitignore", "conversations.json\nlogs/\n");
  git("jeu", "init", "-q", "-b", "main");
  git("jeu", "add", "-A");
  git("jeu", "commit", "-qm", "un");
  git(".", "init", "-q", "--bare", "distant.git");
  git("jeu", "remote", "add", "origin", "../distant.git");
  git("jeu", "push", "-q", "-u", "origin", "main");
  git("jeu", "worktree", "add", "-q", "-b", "eau", "../jeu-eau");
  git("jeu", "worktree", "add", "-q", "-b", "nuit", "worktrees/nuit");
  put("jeu-eau/b.txt", "b");
  git("jeu-eau", "add", "-A");
  git("jeu-eau", "commit", "-qm", "deux");
  put("jeu-eau/c.txt", "c");
  put("jeu/a.txt", "pas commité");
  put("jeu/.better-vibes/conversations.json", JSON.stringify([{ id: "cnotes", title: "Mes notes", pane: "cnotes", pending: false, color: "", kind: "notes", doc: "", parent: "", keep: false }]));
  put("jeu/.claude/settings.local.json", JSON.stringify({ permissions: { defaultMode: "default" } }));
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({ projects: [{ id: PID, path: PROJECT, name: "Jeu", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }] })
  );
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", locale: "fr" }));

  let page;
  const shot = (n) => page.screenshot({ path: path.join(SHOTS, `structure-${n}.png`) });
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORTS.client}`, BV_SERVICE_DEBUG_PORT: String(PORTS.service) },
    });
    page = await windowOf(PORTS.client, "launcher");
    check("la fenêtre est là", !!page);
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((id) => {
      localStorage.setItem(`sidebar:files:${id}`, "1");
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);

    const service = page.getByText("Serveur du jeu", { exact: true });
    const panel = page.locator('[class*="Worktrees"]').first();
    const text = async () => (await panel.innerText()).replace(/\s+/g, " ");
    check("le panneau liste les trois", await until(async () => /jeu-eau/.test(await text()) && /nuit/.test(await text()), 40_000));
    check("le service se voit", (await service.count()) > 0);
    const before = await text();
    check("l'un est mal rangé, un seul", (before.match(/mal rangé/gi) ?? []).length === 1, before);
    check("il a une modification et un commit à pousser", /jeu-eau eau mal rangé 1 modif\. 1 non poussé/i.test(before), before);
    const files = page.locator('[class*="FileTree"]').first();
    const named = (n) => files.getByText(n, { exact: true }).count();
    check("les fichiers montrent le dépôt", await until(async () => (await named("a.txt")) === 1));
    await panel.scrollIntoViewIfNeeded();
    await shot("avant");

    await page.getByRole("button", { name: "Ranger ce projet…" }).click();
    const go = page.getByRole("button", { name: "Ranger", exact: true });
    check("le plan se montre avant d'agir", (await go.count()) === 1 && (await page.getByText("→ worktrees/eau").count()) === 1);
    check("rien n'a bougé", fs.existsSync(path.join(PROJECT, ".git")));
    await shot("plan");
    await go.click();
    check("le dépôt est dans main/", await until(() => fs.existsSync(path.join(PROJECT, "main", ".git")) && !fs.existsSync(path.join(PROJECT, ".better-vibes-migration.json")), 20_000));
    check("le travail non commité a suivi", fs.readFileSync(path.join(PROJECT, "main/a.txt"), "utf8") === "pas commité" && fs.existsSync(path.join(PROJECT, "worktrees/eau/c.txt")));
    check("plus rien n'est mal rangé", await until(async () => /worktree/i.test(await text()) && !/mal rangé|Ranger/i.test(await text())), await text().catch(() => ""));
    await sleep(3000);
    check("le service se voit toujours", (await service.count()) > 0);
    const [s] = await invoke(page, "services_read", { projectId: PID });
    check("et se lance depuis main/", s?.dir === "main", JSON.stringify(s));
    check("la conversation aussi", (await invoke(page, "conversations_list", { projectId: PID }).catch(() => JSON.parse(fs.readFileSync(path.join(PROJECT, ".better-vibes/conversations.json"), "utf8")))).some((c) => c.id === "cnotes"));
    const git = page.locator('[class*="Git"]').filter({ hasText: /modifs/ }).first();
    check("le panneau Git suit le dépôt", await until(async () => /main/.test(await git.innerText()) && !/\bjeu\b/.test(await git.innerText())), await git.innerText().catch(() => ""));
    check("les fichiers aussi", await until(async () => (await named("main")) === 1 && (await named("worktrees")) === 1 && (await named("a.txt")) === 0), await files.innerText().catch(() => ""));
    await shot("apres");
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "structure-echec.png") }).catch(() => {});
  } finally {
    sweep();
    await sleep(1500);
    fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
