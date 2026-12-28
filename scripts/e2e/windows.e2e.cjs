// Deux programmes : le client (les fenêtres) et le service (le moteur).
//
//   PW=<chemin de playwright-core> ANON=<clé publique locale> node scripts/e2e/windows.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Ce qu'on vérifie : un
// lancement normal démarre le service et s'y branche ; les commandes du moteur
// passent par lui ; fermer la dernière fenêtre arrête tout, sauf « rester
// joignable » ; le service seul tourne sans fenêtre ; le réglage de secours
// remet tout dans un seul processus.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const EXE = path.resolve(process.env.BV_EXE || "src-tauri/target/debug/better-vibes.exe");
const SHOTS = path.resolve("mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const LOCAL = path.join(process.env.LOCALAPPDATA, process.env.BV_E2E_ID || "dev.bettervibes.e2e");
const CARD = path.join(CONFIG, "service.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (n, ok, d = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + d}`);
};

const alive = (pid) => {
  try {
    return execSync(`tasklist /FI "PID eq ${pid}" /NH`, { encoding: "utf8" }).includes(String(pid));
  } catch {
    return false;
  }
};
const card = () => {
  try {
    return JSON.parse(fs.readFileSync(CARD, "utf8"));
  } catch {
    return null;
  }
};
const kill = (pid) => {
  try {
    execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" });
  } catch {}
};
/** Tout ce que l'essai a pu laisser tourner sous cet identifiant. D'un seul
 *  geste, et deux fois : un client dont on tue le service le relance. */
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
  const c = card();
  if (c?.pid) kill(c.pid);
  execSync("powershell -NoProfile -Command Start-Sleep -Milliseconds 1500", { stdio: "ignore" });
  all();
}
async function fresh(extra) {
  sweep();
  await sleep(2500);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.writeFileSync(
    path.join(CONFIG, "prefs.json"),
    JSON.stringify({
      personName: "Essai",
      personProfile: "dev",
      remoteUrl: "http://127.0.0.1:54321",
      remoteKey: process.env.ANON,
      ...extra,
    })
  );
}
async function launch(args, port) {
  const app = spawn(EXE, args, {
    stdio: "ignore",
    // `BV_SERVICE_DEBUG_PORT` : lu par l'application d'essai seulement (debug),
    // pour qu'on puisse regarder dans la fenêtre du service.
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      BV_SERVICE_DEBUG_PORT: "9360",
    },
  });
  let exited = false;
  app.on("exit", () => (exited = true));
  await sleep(6000);
  let b = null;
  for (let i = 0; i < 15 && !b && !exited; i++) {
    b = await chromium
      .connectOverCDP(`http://127.0.0.1:${args.includes("--service") ? 9360 : port}`)
      .catch(() => null);
    if (!b) await sleep(1000);
  }
  await sleep(3000);
  return { app, b, exited: () => exited };
}
const labelOf = (p) => p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?");
const labels = async (b) => {
  const out = [];
  for (const p of b.contexts().flatMap((c) => c.pages())) out.push(await labelOf(p));
  return out.sort();
};
const page = async (b, label) => {
  for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)) === label) return p;
};
const invoke = (p, cmd, args = {}) =>
  p.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);

(async () => {
  // 1. Lancement normal : le client lance le service et s'y branche.
  await fresh({});
  let a = await launch([], 9341);
  const c1 = card();
  check("un lancement normal démarre le service", !!c1 && alive(c1.pid) && c1.pid !== a.app.pid, JSON.stringify(c1));
  check("un jeton et deux ports sur la carte", !!c1 && c1.token?.length === 64 && c1.port > 0 && c1.events > 0);
  let l = a.b ? await labels(a.b) : [];
  check("le client ne porte que ses fenêtres", l.join() === "launcher", l.join());
  const home = await page(a.b, "launcher");
  // Le service a sa propre mémoire de navigateur : on s'y branche à part.
  const sb = await chromium.connectOverCDP("http://127.0.0.1:9360").catch(() => null);
  const svc = sb ? await page(sb, "service") : null;
  check("le service a sa fenêtre cachée, dans son propre programme", !!svc);
  check("ce processus est le client", (await invoke(home, "link_role")) === "client");
  check("l'autre est le service", svc ? (await invoke(svc, "link_role")) === "service" : false);
  // Une commande du moteur, vue des deux côtés : même registre.
  const list = await invoke(home, "list_projects");
  check("une commande du moteur répond à travers le lien", Array.isArray(list));
  await invoke(home, "prefs_write", { key: "essaiLien", value: "42" });
  const p = svc ? await invoke(svc, "prefs_read") : {};
  check("ce que le client écrit, le service le lit", p.essaiLien === "42");
  // Une erreur du moteur arrive telle quelle.
  const err = await invoke(home, "read_notes", { id: "inconnu" }).then(
    () => null,
    (e) => String(e)
  );
  check("un refus du moteur arrive tel quel à la fenêtre", !!err && !/service injoignable/.test(err), err ?? "pas d'erreur");
  // Un événement émis par une fenêtre du client arrive dans le service, et l'inverse.
  if (svc) {
    await svc.evaluate(() => {
      window.__got = [];
      const { transformCallback } = window.__TAURI_INTERNALS__;
      return window.__TAURI_INTERNALS__.invoke("plugin:event|listen", {
        event: "notes://changed",
        target: { kind: "Any" },
        handler: transformCallback((e) => window.__got.push(e.payload)),
      });
    });
    await home.evaluate(() => {
      window.__got = [];
      const { transformCallback } = window.__TAURI_INTERNALS__;
      return window.__TAURI_INTERNALS__.invoke("plugin:event|listen", {
        event: "conversations://changed",
        target: { kind: "Any" },
        handler: transformCallback((e) => window.__got.push(e.payload)),
      });
    });
    await invoke(home, "plugin:event|emit", { event: "notes://changed", payload: { projectId: "x", n: 1 } });
    await invoke(svc, "plugin:event|emit", { event: "conversations://changed", payload: { projectId: "y" } });
    await sleep(1200);
    const got = await svc.evaluate(() => window.__got);
    check("un événement du client arrive au service, une fois", got.length === 1 && got[0].n === 1, JSON.stringify(got));
    const back = await home.evaluate(() => window.__got);
    check("un événement du service arrive au client, une fois", back.length === 1 && back[0].projectId === "y", JSON.stringify(back));
  }
  check("le service sait qu'il n'est pas seul", svc ? (await invoke(svc, "service_alone")) === false : false);
  await home.screenshot({ path: path.join(SHOTS, "desktop-launcher.png") });
  // Sans jeton, le service ne répond pas.
  const no = await fetch(`http://127.0.0.1:${c1.port}/invoke/prefs_read`, { method: "POST", body: "{}" });
  const bad1 = await fetch(`http://127.0.0.1:${c1.port}/invoke/prefs_read`, {
    method: "POST",
    headers: { "x-bv-token": "0".repeat(64) },
    body: "{}",
  });
  check("sans jeton, ou avec un faux, le service refuse", no.status === 401 && bad1.status === 401);

  await invoke(home, "plugin:window|destroy", { label: "launcher" }).catch(() => {});
  await sleep(12000);
  check("fermer la dernière fenêtre arrête le client", a.exited());
  check("et le service s'arrête de lui-même", !alive(c1.pid));
  check("sa carte disparaît avec lui", card() === null);

  // 2. « Rester joignable sans fenêtre » : le service survit au client.
  await fresh({ serviceBackground: "on" });
  a = await launch([], 9342);
  const c2 = card();
  const h2 = await page(a.b, "launcher");
  await invoke(h2, "plugin:window|destroy", { label: "launcher" }).catch(() => {});
  await sleep(12000);
  check("réglage mis : le client s'en va", a.exited());
  check("le service reste", !!c2 && alive(c2.pid));
  // Un second lancement retrouve le même service.
  a = await launch([], 9343);
  const c2b = card();
  check("un nouveau lancement se branche sur le service déjà là", !!c2b && c2b.pid === c2.pid);
  const h2b = a.b ? await page(a.b, "launcher") : null;
  check("et ses fenêtres marchent", h2b ? Array.isArray(await invoke(h2b, "list_projects")) : false);
  // Le service disparaît sous le client : il repart de lui-même.
  kill(c2.pid);
  await sleep(14000);
  const c2c = card();
  check("le service tué, tout repart de soi-même", !!c2c && c2c.pid !== c2.pid && alive(c2c.pid), JSON.stringify(c2c));

  // 3. Le service seul, comme sur un poste qui sert.
  await fresh({ serviceBackground: "on" });
  a = await launch(["--service"], 9344);
  l = a.b ? await labels(a.b) : [];
  check("--service : aucune fenêtre visible", l.join() === "service", l.join());
  const c3 = card();
  check("il écrit sa carte", !!c3 && c3.pid === a.app.pid);
  const s3 = a.b ? await page(a.b, "service") : null;
  check("il se sait seul", s3 ? (await invoke(s3, "service_alone")) === true : false);
  // Un second service ne démarre pas.
  const twin = spawn(EXE, ["--service"], { stdio: "ignore" });
  let twinExit = null;
  twin.on("exit", (c) => (twinExit = c));
  await sleep(8000);
  check("un second service se retire", twinExit === 0 && card()?.pid === c3.pid, `sortie ${twinExit}`);

  // 3 bis. Un service d'une autre version (celle d'avant une mise à jour) :
  // le client lui demande de s'arrêter et lance le sien.
  fs.writeFileSync(CARD, JSON.stringify({ ...c3, version: "0.0.1" }));
  const a3 = await launch([], 9346);
  const c3b = card();
  check("un service d'une autre version cède la place", !!c3b && c3b.pid !== c3.pid && alive(c3b.pid) && !alive(c3.pid), JSON.stringify(c3b));
  const h3 = a3.b ? await page(a3.b, "launcher") : null;
  check("et les fenêtres parlent au nouveau", h3 ? (await invoke(h3, "link_role")) === "client" && Array.isArray(await invoke(h3, "list_projects")) : false);

  // 4. Le réglage de secours : un seul processus, comme avant. Ses deux
  // navigateurs (fenêtres, service) héritent du même port de débogage : on
  // parle à celui qui répond, n'importe laquelle de ses pages dit le rôle.
  await fresh({ serviceSplit: "off" });
  a = await launch([], 9345);
  const any = a.b ? a.b.contexts().flatMap((c) => c.pages())[0] : null;
  check("secours : pas de service séparé", card() === null && !a.exited());
  check("un seul processus porte tout, et le dit", any ? (await invoke(any, "link_role")) === "mono" : false);
  check("le moteur répond sans lien", any ? Array.isArray(await invoke(any, "list_projects")) : false);
  if (any) await invoke(any, "plugin:window|destroy", { label: "launcher" }).catch(() => {});
  await sleep(4000);
  check("fermer la dernière fenêtre le quitte", a.exited());

  sweep();
  console.log(bad ? `\n${bad} échec(s)` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
