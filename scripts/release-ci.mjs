// La publication depuis GitHub Actions — le pendant de `release.ps1`, même
// chaîne d'arrivée : les fichiers sur R2, `history.json`, puis `latest.json`
// en dernier. Les installations existantes lisent
// `dl.bettervibes.app/releases/latest.json` ; c'est donc là, et nulle part
// ailleurs, qu'une version devient une mise à jour.
//
//   node scripts/release-ci.mjs check v0.5.2      (NOTES dans l'environnement)
//   node scripts/release-ci.mjs publish <dossier> (VERSION, NOTES, identifiants Cloudflare)
//   RELEASE_DRY_RUN=1 … publish <dossier>        (tout, sauf l'envoi)
//
// `check` refuse avant de construire ce que `release.ps1` refusait : un tag qui
// ne correspond pas à la version écrite dans le dépôt, des notes vides,
// amputées ou en anglais. `publish` reçoit les fichiers de la release GitHub,
// avec leurs signatures, et en tire le `latest.json` pointé vers
// dl.bettervibes.app.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const BUCKET = "better-vibes";
const BASE = "https://dl.bettervibes.app";

function fail(msg) {
  console.error(`::error::${msg}`);
  process.exit(1);
}

function output(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  // Forme multiligne : les notes peuvent contenir des retours à la ligne.
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<__FIN__\n${value}\n__FIN__\n`);
}

function versions() {
  const read = (p) => readFileSync(join(root, p), "utf8");
  return {
    "src-tauri/tauri.conf.json": JSON.parse(read("src-tauri/tauri.conf.json")).version,
    "package.json": JSON.parse(read("package.json")).version,
    "src-tauri/Cargo.toml": read("src-tauri/Cargo.toml").match(/^version = "([^"]+)"/m)?.[1],
  };
}

// Mêmes filets que `release.ps1`, pour les mêmes raisons : les notes partent
// telles quelles dans l'application et sur le site.
function checkNotes(notes) {
  if (!notes) fail("Notes de version absentes : le message du tag annoté les porte (git tag -a vX.Y.Z -m \"...\").");
  const words = notes.toLowerCase().split(/[^\p{L}']+/u).filter(Boolean);
  if (words.length < 3) fail(`Notes trop courtes : « ${notes} »`);
  const en = ["the", "and", "is", "are", "now", "with", "for", "no", "longer", "when", "from", "to", "of", "in", "it", "its", "be", "can", "your", "you"];
  const fr = ["le", "la", "les", "et", "est", "sont", "un", "une", "des", "du", "de", "plus", "quand", "dans", "sur", "pour", "au", "aux", "ne", "se"];
  const count = (list) => words.filter((w) => list.includes(w)).length;
  if (count(en) > count(fr)) fail(`Notes en anglais ? Elles s'écrivent en français : « ${notes} »`);
}

function check(tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? "")) fail(`Tag inattendu : ${tag} (attendu vX.Y.Z)`);
  const version = tag.slice(1);
  const found = versions();
  const off = Object.entries(found).filter(([, v]) => v !== version);
  if (off.length) {
    fail(`Le tag ${tag} ne correspond pas au dépôt : ${off.map(([f, v]) => `${f} = ${v}`).join(", ")}`);
  }
  const notes = (process.env.NOTES ?? "").trim();
  checkNotes(notes);
  console.log(`Version ${version} — notes : ${notes}`);
  output("version", version);
  output("notes", notes);
}

function put(key, file, contentType) {
  const args = ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote"];
  if (contentType) args.push("--content-type", contentType);
  console.log(`→ ${key}`);
  // À blanc : tout sauf l'envoi, pour relire ce qui partirait.
  if (process.env.RELEASE_DRY_RUN) return;
  execFileSync("npx", ["--yes", ...args], { stdio: "inherit", cwd: root });
}

async function publish(dir) {
  const version = process.env.VERSION;
  const notes = (process.env.NOTES ?? "").trim();
  if (!version) fail("VERSION absente");
  checkNotes(notes);
  if (!process.env.RELEASE_DRY_RUN && (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID)) {
    fail("Identifiants Cloudflare absents (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID)");
  }

  // Le manifeste se déduit des signatures, comme dans `release.ps1`. Pas
  // celui de tauri-action : quatre constructions qui le complètent en même
  // temps sur la même release peuvent s'écraser une plateforme.
  const files = readdirSync(dir);
  const platformOf = (f) => {
    if (/_x64-setup\.exe\.sig$/.test(f)) return "windows-x86_64";
    if (/\.AppImage\.sig$/.test(f)) return "linux-x86_64";
    if (/\.app\.tar\.gz\.sig$/.test(f)) {
      if (/aarch64|arm64/.test(f)) return "darwin-aarch64";
      if (/x64|x86_64/.test(f)) return "darwin-x86_64";
      fail(`Architecture macOS illisible dans ${f}`);
    }
    return null;
  };
  const platforms = {};
  for (const sig of files.filter((f) => f.endsWith(".sig"))) {
    const name = platformOf(sig);
    if (!name) continue;
    if (platforms[name]) fail(`Deux fichiers pour ${name} : ${sig}`);
    const file = sig.slice(0, -".sig".length);
    if (!files.includes(file)) fail(`Signature sans fichier : ${sig}`);
    if (!file.includes(version) && name === "windows-x86_64") fail(`${file} ne porte pas la version ${version}`);
    platforms[name] = {
      signature: readFileSync(join(dir, sig), "utf8").trim(),
      url: `${BASE}/releases/${version}/${encodeURIComponent(file)}`,
    };
  }
  // Windows reste obligatoire : c'est la seule plateforme déjà installée chez
  // des gens. Une publication qui l'aurait perdue en route ne part pas.
  if (!platforms["windows-x86_64"]) fail("Pas d'installateur Windows signé dans la release");
  console.log(`Plateformes : ${Object.keys(platforms).join(", ")}`);

  const pub_date = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  writeFileSync(join(dir, "latest.json"), JSON.stringify({ version, notes, pub_date, platforms }, null, 2));

  // Le fil des versions repart de ce qui est en ligne : c'est le seau qui fait
  // foi, quelle que soit la machine qui publie.
  let history = [];
  try {
    const res = await fetch(`${BASE}/releases/history.json`, { cache: "no-store" });
    if (res.ok) history = [].concat(await res.json());
    else throw new Error(String(res.status));
  } catch (e) {
    fail(`Historique en ligne illisible (${e.message}) : on ne publie pas un fil amputé.`);
  }
  history = [{ version, date: pub_date, notes }, ...history.filter((h) => h.version !== version)];
  writeFileSync(join(dir, "history.json"), JSON.stringify(history, null, 2));

  // Les fichiers d'abord, le manifeste en dernier : publié avant, il enverrait
  // les installations chercher ce qui n'existe pas encore.
  // Les symboles Windows restent sur la release GitHub : ils servent à lire un
  // gel, pas à installer.
  const assets = readdirSync(dir).filter(
    (f) => !["latest.json", "history.json"].includes(f) && !f.includes("symboles"),
  );
  for (const f of assets) put(`releases/${version}/${f}`, join(dir, f));
  // Les adresses stables, sans numéro : celle de Windows est déjà sur le site
  // (`releases/latest/better-vibes_x64-setup.exe`), les autres suivent la même règle.
  for (const f of assets) {
    if (f.endsWith(".sig") || f.endsWith(".app.tar.gz")) continue;
    put(`releases/latest/${f.replace(`_${version}`, "")}`, join(dir, f));
  }
  put("releases/history.json", join(dir, "history.json"), "application/json");
  put("releases/latest.json", join(dir, "latest.json"), "application/json");
  console.log(`better-vibes ${version} publié sur ${BASE}.`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "check") check(arg);
else if (cmd === "publish") await publish(arg);
else fail("usage : release-ci.mjs check <tag> | publish <dossier>");
