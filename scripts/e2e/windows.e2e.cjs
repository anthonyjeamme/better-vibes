// Fenêtres : le service et l'accueil cohabitent ; fermer la dernière fenêtre quitte, sauf « rester joignable ».
const { chromium } = require(process.env.PW);
const { spawn, execSync } = require("child_process");
const fs = require("fs"); const path = require("path");
const EXE = path.resolve("src-tauri/target/debug/better-vibes.exe"); const SHOTS = path.resolve("mobile/scratch/shots");
const CONFIG = path.join(process.env.APPDATA, "dev.bettervibes.e2e");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let bad = 0; const check = (n, ok, d = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok || !d ? "" : " — " + d}`); };
function prefs(extra) {
  fs.rmSync(CONFIG, { recursive: true, force: true }); fs.rmSync(path.join(process.env.LOCALAPPDATA, "dev.bettervibes.e2e"), { recursive: true, force: true });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.writeFileSync(path.join(CONFIG, "prefs.json"), JSON.stringify({ personName: "Essai", personProfile: "dev", remoteUrl: "http://127.0.0.1:54321", remoteKey: process.env.ANON, ...extra }));
}
async function launch(args, port) {
  const app = spawn(EXE, args, { stdio: "ignore", env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  let exited = false; app.on("exit", () => (exited = true));
  await sleep(7000);
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
  return { app, b, exited: () => exited, kill: () => { try { execSync(`taskkill /PID ${app.pid} /T /F`, { stdio: "ignore" }); } catch {} } };
}
const labels = async (b) => { const out = []; for (const p of b.contexts().flatMap(c => c.pages())) out.push(await p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "?")); return out.sort(); };
const page = async (b, label) => { for (const p of b.contexts().flatMap(c => c.pages())) if ((await p.evaluate(() => window.__TAURI_INTERNALS__.metadata.currentWindow.label).catch(() => "")) === label) return p; };
(async () => {
  // 1. Lancement normal, réglage coupé.
  prefs({});
  let a = await launch([], 9341);
  let l = await labels(a.b);
  check("lancement normal : un accueil et le service", l.join() === "launcher,service", l.join());
  const svc = await page(a.b, "service");
  check("la fenêtre de service ne dessine rien", (await svc.evaluate(() => document.getElementById("root").childElementCount)) === 0);
  const home = await page(a.b, "launcher");
  await home.screenshot({ path: path.join(SHOTS, "desktop-launcher.png") });
  // Le compte : la fenêtre de connexion, avec l'appairage.
  const btn = home.getByText("Se connecter").first();
  if (await btn.count()) { await btn.click(); await sleep(500); const link = home.getByText("Machine d'organisation : entrer un code d'appairage"); check("la connexion propose l'appairage", (await link.count()) > 0); if (await link.count()) { await link.click(); await sleep(300); } await home.screenshot({ path: path.join(SHOTS, "desktop-account.png") }); }
  else check("bouton « Se connecter » présent", false);
  await home.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:window|destroy", { label: "launcher" })).catch(() => {});
  await sleep(3000);
  check("réglage coupé : fermer la dernière fenêtre quitte l'application", a.exited());
  a.kill();

  // 2. « Rester joignable sans fenêtre ».
  prefs({ serviceBackground: "on" });
  a = await launch([], 9342);
  const h2 = await page(a.b, "launcher");
  await h2.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:window|destroy", { label: "launcher" })).catch(() => {});
  await sleep(3000);
  check("réglage mis : l'application reste, sans fenêtre", !a.exited());
  l = a.exited() ? [] : await labels(a.b);
  check("il ne reste que le service", l.join() === "service", l.join());
  const s2 = await page(a.b, "service");
  check("le service se sait seul", s2 ? await s2.evaluate(() => window.__TAURI_INTERNALS__.invoke("service_alone")) : false);
  a.kill();

  // 3. Lancé avec la session.
  prefs({ serviceBackground: "on" });
  a = await launch(["--background"], 9343);
  l = await labels(a.b);
  check("--background : aucune fenêtre visible, le service seul", l.join() === "service", l.join());
  a.kill();
  console.log(bad ? `\n${bad} échec(s)` : "\ntout passe"); process.exit(bad ? 1 : 0);
})();
