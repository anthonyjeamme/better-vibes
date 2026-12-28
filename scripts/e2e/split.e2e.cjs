// Le travail, à travers le lien : un vrai tour d'agent depuis une fenêtre du
// client, puis ce que le service fait seul quand plus aucune fenêtre ne montre
// le projet — l'atelier caché qui prend une tâche, et qui rend la main dès
// qu'une fenêtre revient.
//
//   PW=<chemin de playwright-core> node scripts/e2e/split.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Fait tourner de vrais agents,
// brièvement : deux tours d'un mot.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve("mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const LOCAL = path.join(process.env.LOCALAPPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + String(d).slice(0, 400)}`);
};
async function until(fn, ms, step = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}
function sweep() {
  const all = () => {
    try {
      execSync(
        `powershell -NoProfile -Command "Get-Process better-vibes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE}' } | Stop-Process -Force"`,
        { stdio: "ignore" }
      );
    } catch {}
  };
  all();
  execSync("powershell -NoProfile -Command Start-Sleep -Milliseconds 1500", { stdio: "ignore" });
  all();
}
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
const page = async (b, label) => {
  for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)) === label) return p;
};
const invoke = (p, cmd, args = {}) =>
  p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
async function connect(port) {
  for (let i = 0; i < 20; i++) {
    const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
    if (b) return b;
    await sleep(1000);
  }
  return null;
}
function launch(args, port) {
  return spawn(EXE, args, {
    stdio: "ignore",
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      BV_SERVICE_DEBUG_PORT: "9360",
    },
  });
}

(async () => {
  sweep();
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  const run = Date.now().toString(36);
  const PROJECT = path.join(os.tmpdir(), `bv-split-${run}`);
  fs.mkdirSync(path.join(PROJECT, ".claude"), { recursive: true });
  execSync("git init -q", { cwd: PROJECT });
  fs.writeFileSync(path.join(PROJECT, "README.md"), "# Projet d'essai\n");
  // Le mode est choisi d'avance : la question « Claude doit-il demander ? » ne
  // se pose pas, et rien ne recouvre l'écran.
  fs.writeFileSync(
    path.join(PROJECT, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { defaultMode: "default" } })
  );
  const PID = "split-project";
  fs.writeFileSync(
    path.join(CONFIG, "projects.json"),
    JSON.stringify({
      projects: [
        { id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" },
      ],
    })
  );
  // « Rester joignable » : le service doit survivre à la fermeture des fenêtres.
  fs.writeFileSync(
    path.join(CONFIG, "prefs.json"),
    JSON.stringify({ personName: "Essai", personProfile: "dev", serviceBackground: "on", remoteUrl: "http://127.0.0.1:1", remoteKey: "x" })
  );

  try {
    // ── 1. Une fenêtre du client ouvre le projet et parle à l'agent.
    launch([], 9351);
    const b = await connect(9351);
    const sb = await connect(9360);
    const home = b ? await page(b, "launcher") : null;
    const svc = sb ? await page(sb, "service") : null;
    check("le client et le service sont là", !!home && !!svc);
    if (!home || !svc) throw new Error("pas de fenêtres");

    const opened = await invoke(home, "open_project", { id: PID, currentLabel: "launcher" });
    check("le client ouvre un projet du registre que tient le service", opened?.project?.name === "Essai", JSON.stringify(opened));
    check("le service sait qu'une fenêtre le montre", await until(() => invoke(svc, "project_held", { projectId: PID }), 5000));
    await home.evaluate((id) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(id)}`);
      location.reload();
    }, PID);
    await sleep(6000);
    // Le rechargement a pu fermer la question du mode : on la tranche si elle est là.
    const keep = home.getByText("Qu'il demande");
    if (await keep.count()) await keep.first().click();

    const box = home.locator('[contenteditable="true"]').first();
    const ready = await until(async () => (await box.count()) > 0, 60_000);
    check("l'atelier s'affiche, avec de quoi écrire", !!ready);
    await home.screenshot({ path: path.join(SHOTS, "split-workspace.png") });
    await box.click();
    await home.keyboard.type("Réponds exactement « essai reçu », sans utiliser aucun outil.");
    await home.keyboard.press("Enter");
    const replied = await until(async () => /essai re[çc]u/i.test((await home.locator("body").innerText()).split("sans utiliser aucun outil").pop() ?? ""), 180_000, 1500);
    check("un tour d'agent passe par le lien : la réponse s'affiche dans la fenêtre", !!replied);
    await home.screenshot({ path: path.join(SHOTS, "split-turn.png") });
    const logs = path.join(PROJECT, ".better-vibes", "logs");
    const kept = await until(async () => {
      const files = fs.existsSync(logs) ? fs.readdirSync(logs).filter((n) => n.startsWith("transcript-")) : [];
      return files.some((n) => /essai re[çc]u/i.test(fs.readFileSync(path.join(logs, n), "utf8")));
    }, 20_000);
    check("le fil est écrit sur le disque par le service, pour la fenêtre", !!kept);
    const convs = await invoke(home, "conversations_list", { projectId: PID });
    check("la conversation existe côté service", Array.isArray(convs) && convs.length >= 1);

    // ── 1 bis. L'aperçu : une fenêtre du client, qui tient du service l'adresse
    // où la page observée lui parle.
    const before = b.contexts().flatMap((c) => c.pages()).length;
    const pv = await invoke(home, "open_preview", { url: "https://example.com/", title: "Exemple", projectId: PID }).then(() => null, (e) => String(e));
    check("l'aperçu s'ouvre depuis le client", pv === null, pv);
    const tabs = await until(async () => {
      for (const p of b.contexts().flatMap((c) => c.pages())) {
        const l = await labelOf(p);
        if (l.startsWith("preview")) {
          const t = await invoke(p, "preview_tabs", { label: l.replace(/-chrome$/, "") }).catch(() => null);
          if (Array.isArray(t) && t.length) return t;
        }
      }
      return null;
    }, 20_000);
    check("avec son onglet", !!tabs, `${before} page(s) avant`);
    await home.screenshot({ path: path.join(SHOTS, "split-after-preview.png") }).catch(() => {});

    // ── 2. La fenêtre se ferme : le service reste, et prend une tâche seul.
    const stamp = new Date().toLocaleString("sv-SE").replace(" ", "T");
    const id = stamp.replace(/[^0-9]/g, "");
    const task = await invoke(svc, "task_create", {
      projectId: PID,
      title: "Dire bonjour",
      stamp,
      id,
      request: "Réponds seulement « bonjour ». Ne modifie aucun fichier, n'utilise aucun outil.",
    });
    check("une tâche attend", task?.state === "en_attente", JSON.stringify(task));
    await invoke(home, "plugin:window|destroy", { label: "launcher" }).catch(() => {});
    await sleep(5000);
    check("plus aucune fenêtre ne montre le projet", (await invoke(svc, "project_held", { projectId: PID })) === false);
    check("rien n'est monté dans la fenêtre de service", (await svc.evaluate(() => document.getElementById("root").childElementCount)) === 0);

    // Ce que fait le moteur quand un agent demande `task_start` sans fenêtre.
    await invoke(svc, "plugin:event|emit", { event: "service://mount", payload: { projectId: PID } });
    const mounted = await until(async () => (await svc.evaluate(() => document.getElementById("root").childElementCount)) > 0, 30_000);
    check("le service monte l'atelier caché du projet", !!mounted);
    await sleep(6000);
    await invoke(svc, "plugin:event|emit", { event: "tasks://start", payload: { projectId: PID, id } });
    const taken = await until(async () => {
      const list = await invoke(svc, "tasks_list", { projectId: PID });
      const t = list.find((x) => x.id === id);
      return t && t.state !== "en_attente" ? t : null;
    }, 60_000);
    check("l'atelier caché prend la tâche, sans aucune fenêtre", !!taken, JSON.stringify(taken));
    const moved = await until(async () => {
      const list = await invoke(svc, "tasks_list", { projectId: PID });
      const t = list.find((x) => x.id === id);
      return t && !["en_attente", "en_cours", "cadrage"].includes(t.state) ? t : null;
    }, 240_000, 2000);
    check(`et l'agent la mène au bout (${moved?.state ?? "?"})`, !!moved);

    // ── 3. Une fenêtre revient : l'atelier caché se retire.
    launch([], 9352);
    const b2 = await connect(9352);
    const home2 = b2 ? await until(() => page(b2, "launcher"), 20_000) : null;
    check("un nouveau lancement retrouve le service", !!home2);
    if (home2) {
      await invoke(home2, "open_project", { id: PID, currentLabel: "launcher" });
      const gone = await until(async () => (await svc.evaluate(() => document.getElementById("root").childElementCount)) === 0, 15_000);
      check("la fenêtre ouvre le projet : l'atelier caché rend la main", !!gone);
    }
  } catch (e) {
    check("l'essai est allé au bout", false, e instanceof Error ? e.message : String(e));
  }
  sweep();
  await sleep(1000);
  fs.rmSync(PROJECT, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  console.log(bad ? `\n${bad} échec(s)` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
