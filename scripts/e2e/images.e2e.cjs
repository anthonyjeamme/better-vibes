// Les images qu'un agent nomme, sous toutes les formes : un projet jetable, sa
// session dans un sous-dossier, et le fil tel que l'agent l'écrit.
//
//   node scripts/e2e/images.e2e.cjs
//
// après le build d'essai (voir desktop.e2e.mjs). Le téléphone est vérifié avec
// ses vrais composants et les vraies copies du poste (`image_for_phone`) ; seul
// le seau est simulé, donc pas besoin de Supabase.
const { chromium } = require(process.env.PW || require("path").join(require("os").tmpdir(), "bv-pw", "node_modules", "playwright-core"));
const { spawn, execSync } = require("child_process");
const { deflateSync, crc32 } = require("zlib");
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
async function until(fn, ms = 20_000, step = 200) {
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

/** Un PNG uni de 1200 × 800 : sa couleur dit quel fichier a été montré. */
function png([r, g, b]) {
  const [w, h] = [1200, 800];
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from([r, g, b]))]);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

(async () => {
  const { imagePaths, fixImageLinks } = await import("../../src/lib/agentImages.ts");
  sweep();
  await sleep(1000);
  for (const d of [CONFIG, LOCAL]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const id = Date.now().toString(36);
  const PROJECT = path.join(os.tmpdir(), `bv images-${id}`);
  const OUTSIDE = path.join(os.tmpdir(), `bv-dehors-${id}.png`);
  const SESSION = `e2e-${id}`;
  const TEMP = path.join(os.tmpdir(), "claude", `bv-e2e-${id}`);
  const PID = "images-project";
  const CONV = "cimagesessai";
  const at = (...p) => path.join(PROJECT, ...p);
  const put = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.isBuffer(data) ? data : JSON.stringify(data));
  };
  const C = {
    rouge: [220, 30, 30], vert: [30, 160, 60], bleu: [30, 60, 220], jaune: [230, 200, 20], violet: [140, 40, 180],
    cyan: [20, 180, 190], orange: [240, 130, 20], gris: [120, 120, 120], rose: [240, 120, 180], brun: [110, 70, 40], marine: [10, 20, 90],
  };
  put(at("worktrees/w/shots/wt.png"), png(C.rouge));
  put(at("shots/wt.png"), png(C.gris)); // la même, à la racine : le dossier de la conversation gagne
  put(at("shots/racine.png"), png(C.vert));
  put(at(".better-vibes/captures/x/foo.png"), png(C.bleu));
  put(at(".better-vibes/captures/x/lien.png"), png(C.jaune));
  put(at(".better-vibes/captures/y/seul.png"), png(C.violet));
  put(at(".better-vibes/captures/a/deux.png"), png(C.gris));
  put(at(".better-vibes/captures/b/deux.png"), png(C.brun));
  put(at("shots/avec espace (1).png"), png(C.cyan));
  put(at(".better-vibes/captures/x/absolue.png"), png(C.orange));
  put(path.join(TEMP, SESSION, "scratchpad", "brouillon.png"), png(C.rose));
  put(at("shots/fichier.png"), png(C.marine));
  put(OUTSIDE, png(C.brun));

  // [ce que l'agent écrit, la couleur attendue (null : introuvable), hors du téléphone]
  const forms = [
    ["![wt](shots/wt.png)", "rouge"],
    ["![racine](shots/racine.png)", "vert"],
    ["![foo](.better-vibes/captures/x/foo.png)", "bleu"],
    ["[la capture](.better-vibes/captures/x/lien.png)", "jaune"],
    ["![seul](seul.png)", "violet"],
    ["[brouillon](brouillon.png)", "rose"],
    [`![absolue](${at(".better-vibes\\captures\\x\\absolue.png")})`, "orange"],
    ["`shots/avec espace (1).png`", "cyan"],
    [`![fichier](file:///${at("shots/fichier.png").replace(/\\/g, "/").replace(/ /g, "%20")})`, "marine"],
    [`[dehors](${OUTSIDE})`, "brun", true],
    ["![deux](deux.png)", null],
    ["![rien](captures/rien.png)", null],
  ];
  const text = "Voilà.\n\n" + forms.map(([f]) => f).join("\n\n") + "\n\nFin.";
  put(at(".better-vibes/conversations.json"), [{ id: CONV, title: "Images", pane: CONV, pending: false, color: "", kind: "", doc: "", parent: "", keep: false }]);
  put(at(`.better-vibes/logs/transcript-${CONV}.json`), [{ kind: "user", text: "Montre les images." }, { kind: "agent", text }]);
  put(path.join(CONFIG, "projects.json"), {
    projects: [{ id: PID, path: PROJECT, name: "Essai", status: "active", createdAt: Date.now(), lastOpenedAt: Date.now(), accent: 3, group: "" }],
  });
  put(path.join(CONFIG, "prefs.json"), { personName: "Essai", personProfile: "dev", locale: "fr" });
  put(path.join(CONFIG, "sessions.json"), { [CONV]: { id: SESSION, kind: "conversation", dir: "worktrees/w" } });

  const near = (got, want) => !!got && got.every((v, i) => Math.abs(v - want[i]) < 12);
  /** La couleur du centre d'une image affichée, et sa largeur réelle. */
  const colorOf = (img) =>
    img.evaluate(async (el) => {
      await el.decode();
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const x = c.getContext("2d");
      x.drawImage(el, el.naturalWidth / 2, el.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
      return { rgb: [...x.getImageData(0, 0, 1, 1).data].slice(0, 3), width: el.naturalWidth };
    });
  const paths = imagePaths(text);
  check("chaque forme est reconnue", paths.length === forms.length, JSON.stringify(paths));
  const pathOf = (form) => imagePaths(form)[0];
  /** Le même parcours des deux côtés : seuls les sélecteurs changent. */
  async function visit(page, who, { shot, lost, box, colors }) {
    const thumbs = forms.filter((f) => colors(f)).length;
    await until(async () => (await page.locator(`${shot} img`).count()) >= thumbs);
    for (const f of forms) {
      const want = colors(f);
      const p = pathOf(f[0]);
      if (!want) {
        const says = await page.locator(lost).allInnerTexts();
        const name = p.split(/[\\/]/).pop();
        check(`${who} : ${f[0]} → le dit, avec le chemin`, says.some((s) => s.includes(p) || s.includes(p.replace(/\\/g, "/"))), `${name} : ${JSON.stringify(says)}`);
        continue;
      }
      let ok = null;
      for (const el of await page.locator(`${shot} img`).all()) if (near((await colorOf(el)).rgb, C[want])) ok = el;
      check(`${who} : ${f[0]} → ${want}`, !!ok);
      if (!ok) continue;
      await ok.click();
      const big = page.locator(`${box} img`);
      const full = await until(async () => { const c = await colorOf(big); return c.width >= 1200 && c; }, 8000);
      check(`${who} : … et s'ouvre en grand`, near(full?.rgb, C[want]), JSON.stringify(full));
      await page.keyboard.press("Escape");
      await until(async () => (await big.count()) === 0, 3000);
    }
    await page.getByRole("link", { name: "la capture" }).click();
    const big = await until(async () => near((await colorOf(page.locator(`${box} img`))).rgb, C.jaune), 8000);
    check(`${who} : un clic sur le lien ouvre l'image`, !!big);
    await page.keyboard.press("Escape");
  }

  let page, b, vite, phone;
  try {
    spawn(EXE, [], {
      stdio: "ignore",
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9371", BV_SERVICE_DEBUG_PORT: "9372" },
    });
    b = await until(() => chromium.connectOverCDP("http://127.0.0.1:9371"), 40_000, 1000);
    page = await until(async () => {
      for (const p of b.contexts().flatMap((c) => c.pages())) if ((await labelOf(p)).startsWith("launcher")) return p;
    });
    await invoke(page, "open_project", { id: PID, currentLabel: "launcher" });
    await page.evaluate((pid) => {
      history.replaceState({}, "", `${location.pathname}?project=${encodeURIComponent(pid)}`);
      location.reload();
    }, PID);
    const keep = page.getByText("Qu'il demande");
    await until(async () => (await keep.count()) > 0, 5000);
    if (await keep.count()) await keep.first().click();
    if (!(await until(async () => (await page.locator("button[data-shot]").count()) > 0, 10_000)))
      await page.getByText("Images", { exact: true }).first().click();

    await visit(page, "PC", {
      shot: "button[data-shot]", lost: "[class*=lost]", box: "[class*=lightbox]", colors: (f) => f[1],
    });
    await page.locator("button[data-shot]").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, "images-1-pc.png") });

    // ── Le téléphone : les copies que le poste enverrait.
    const store = new Map();
    const img = [];
    for (const [n, p] of paths.entries()) {
      const got = await invoke(page, "image_for_phone", { projectId: PID, path: p, bytes: true, conversation: CONV }).catch((e) => String(e));
      if (typeof got === "string" && got.includes("outside project")) img.push({ p, far: true });
      else if (!got?.data) img.push({ p });
      else {
        store.set(`u/${n}.jpg`, Buffer.from(got.data, "base64"));
        img.push({ p, s: `u/${n}.jpg` });
      }
    }
    // Une page d'essai, servie par Vite à côté de l'app : rien n'est écrit dans `mobile/src`.
    const page2 = path.resolve("mobile", `images-e2e-${id}.html`);
    const cleanup = () => fs.rmSync(page2, { force: true });
    process.on("exit", cleanup);
    fs.writeFileSync(page2, `<!doctype html><meta name=viewport content="width=device-width"><div id=root></div><script type=module src="./${path.basename(page2)}.tsx"></script>`);
    const entry = `${page2}.tsx`;
    process.on("exit", () => fs.rmSync(entry, { force: true }));
    fs.writeFileSync(entry, `import { createRoot } from "react-dom/client";
import Markdown from "./src/Markdown";
import Shots from "./src/Shots";
import "./src/style.css";
createRoot(document.getElementById("root")!).render(<div className="thread"><div className="msg agent"><Markdown>{${JSON.stringify(fixImageLinks(text))}}</Markdown><Shots img={${JSON.stringify(img)}} /></div></div>);`);
    vite = spawn(process.execPath, [path.resolve("mobile/node_modules/vite/bin/vite.js"), "--port", "1449", "--strictPort", "--host", "127.0.0.1"], { cwd: path.resolve("mobile"), stdio: "ignore" });
    phone = await chromium.launch({ channel: "msedge" });
    const ctx = await phone.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await ctx.route("**/storage/v1/object/sign/**", async (r) => {
      const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
      if (r.request().method() === "OPTIONS") return r.fulfill({ status: 200, headers: cors });
      if (r.request().method() === "POST")
        return r.fulfill({ json: r.request().postDataJSON().paths.map((p) => ({ path: p, signedURL: `/object/sign/attachments/${p}?token=x`, error: null })), headers: cors });
      const key = new URL(r.request().url()).pathname.split("/attachments/")[1];
      return r.fulfill({ body: store.get(key), contentType: "image/jpeg", headers: cors });
    });
    const tel = await ctx.newPage();
    // `crossOrigin` pour que l'essai puisse lire la couleur ; l'app n'en a pas besoin.
    await tel.addInitScript(() => {
      const make = document.createElement.bind(document);
      document.createElement = (t, o) => { const e = make(t, o); if (t === "img") e.crossOrigin = "anonymous"; return e; };
    });
    await until(async () => (await tel.goto(`http://127.0.0.1:1449/${path.basename(page2)}`)).ok(), 30_000, 500);
    await visit(tel, "téléphone", {
      shot: ".shot", lost: ".shot-lost", box: ".lightbox", colors: (f) => (f[2] ? null : f[1]),
    });
    check("téléphone : hors du projet, il le dit", (await tel.getByText("Hors du projet").count()) === 1);
    await tel.screenshot({ path: path.join(SHOTS, "images-2-telephone.png"), fullPage: true });
  } catch (e) {
    check("allé au bout", false, e?.stack ?? e);
    await page?.screenshot({ path: path.join(SHOTS, "images-echec.png") }).catch(() => {});
  } finally {
    await phone?.close().catch(() => {});
    vite?.kill();
    sweep();
    await sleep(1000);
    for (const p of [PROJECT, OUTSIDE, TEMP]) fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  console.log(bad ? `\n${bad} en échec` : "\ntout passe");
  process.exit(bad ? 1 : 0);
})();
