// Copie le pont Claude (`sidecar/claude.mjs`) et le SDK Claude Agent dans
// `src-tauri/vendor/`, pour qu'ils partent avec l'application.
//
// **Pourquoi ne pas embarquer `node_modules/` directement.** pnpm n'installe
// pas des dossiers mais des liens symboliques vers un magasin partagé : sur la
// machine de développement tout fonctionne, et l'installateur ne recopie que
// des liens qui ne pointent nulle part. On refait donc une installation **à
// plat**, avec npm, dans un dossier à nous ; npm écrit de vrais fichiers.
//
// **Sans le binaire de Claude Code.** Le SDK le publie en dépendance optionnelle
// par plateforme, et il pèse des centaines de mégaoctets — pour un outil dont
// l'utilisateur a déjà le moteur installé. Le pont reçoit le chemin du Claude
// Code de la machine (`pathToClaudeCodeExecutable`).
//
// Deux dépendances externes restent, annoncées plutôt que devinées : Node, pour
// exécuter le pont, et Claude Code lui-même.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const vendor = join(root, "src-tauri", "vendor");
const pkgName = "@anthropic-ai/claude-agent-sdk";
const bridge = join(root, "sidecar", "claude.mjs");

// La version installée ici fait foi : on embarque ce avec quoi on a testé.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.dependencies[pkgName];

const target = join(vendor, "node_modules", pkgName, "sdk.mjs");
const stamp = join(vendor, ".version");
// Le tampon porte le pont : une copie faite avant sa dernière version n'est
// plus « en place ».
const wanted = `${version}+${readFileSync(bridge, "utf8").length}`;

if (existsSync(target) && existsSync(stamp) && readFileSync(stamp, "utf8") === wanted) {
  console.log(`[vendor] ${pkgName}@${version} et le pont déjà en place`);
  process.exit(0);
}

console.log(`[vendor] installation de ${pkgName}@${version}…`);
rmSync(vendor, { recursive: true, force: true });
mkdirSync(vendor, { recursive: true });

// Un `package.json` minimal : sans lui npm remonte chercher celui du dépôt.
writeFileSync(
  join(vendor, "package.json"),
  JSON.stringify({ name: "better-vibes-vendor", private: true, version: "0.0.0", type: "module" }, null, 2)
);

// `shell: true` sur Windows : depuis Node 22, lancer un `.cmd` directement est
// refusé, et `npm` n'existe que sous cette forme.
execFileSync(
  "npm",
  ["install", "--no-audit", "--no-fund", "--omit=dev", "--omit=optional", `${pkgName}@${version}`],
  { cwd: vendor, stdio: "inherit", shell: process.platform === "win32" }
);

if (!existsSync(target)) {
  console.error(`[vendor] échec : ${target} absent après installation`);
  process.exit(1);
}

copyFileSync(bridge, join(vendor, "claude.mjs"));
writeFileSync(stamp, wanted);
console.log("[vendor] prêt");
