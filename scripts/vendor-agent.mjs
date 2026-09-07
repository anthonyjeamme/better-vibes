// Copie l'adaptateur ACP et toutes ses dépendances dans `src-tauri/vendor/`,
// pour qu'ils partent avec l'application.
//
// **Pourquoi ne pas embarquer `node_modules/` directement.** pnpm n'installe
// pas des dossiers mais des liens symboliques vers un magasin partagé : sur la
// machine de développement tout fonctionne, et l'installateur ne recopie que
// des liens qui ne pointent nulle part. C'est exactement l'erreur qu'on a vue —
// « adaptateur introuvable » sur une application par ailleurs complète.
//
// On refait donc une installation **à plat**, avec npm, dans un dossier à nous.
// npm écrit de vrais fichiers ; le dossier obtenu se recopie tel quel.
//
// **Sans le binaire de Claude Code.** Le SDK le publie en dépendance optionnelle
// par plateforme, et il pèse 253 Mo à lui seul — un installateur de cette taille
// pour un outil dont l'utilisateur a déjà le moteur installé. L'adaptateur
// respecte `CLAUDE_CODE_EXECUTABLE` : on lui désigne celui de la machine.
//
// Deux dépendances externes restent, et elles sont annoncées plutôt que
// devinées : Node, pour exécuter l'adaptateur, et Claude Code lui-même.

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const vendor = join(root, "src-tauri", "vendor");
const pkgName = "@agentclientprotocol/claude-agent-acp";

// La version installée ici fait foi : on embarque ce avec quoi on a testé, pas
// ce que le registre publiera demain.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.dependencies[pkgName];

// **Le patch aussi.** pnpm rapièce l'adaptateur à l'installation (`patches/`,
// déclaré dans `pnpm.patchedDependencies`) ; npm, lui, ne sait rien de ce
// mécanisme et installerait l'adaptateur d'origine. C'est le cas exact où la
// version de développement et la version publiée divergent sans que rien ne le
// dise : ici, on l'a vu avec un message glissé en cours de tour qui tuait le
// tour en publié seulement. Le même fichier de patch s'applique donc aux deux.
const patchRel = pkg.pnpm?.patchedDependencies?.[`${pkgName}@${version}`] ?? null;
const patch = patchRel ? join(root, patchRel) : null;
if (patchRel && !existsSync(patch)) {
  console.error(`[vendor] patch déclaré mais introuvable : ${patchRel}`);
  process.exit(1);
}

const target = join(vendor, "node_modules", pkgName, "dist", "index.js");
const stamp = join(vendor, ".version");
// Le tampon porte le patch : une copie faite avant lui n'est plus « en place ».
const wanted = patch ? `${version}+${readFileSync(patch, "utf8").length}` : version;

if (existsSync(target) && existsSync(stamp) && readFileSync(stamp, "utf8") === wanted) {
  console.log(`[vendor] ${pkgName}@${version} déjà en place`);
  process.exit(0);
}

console.log(`[vendor] installation de ${pkgName}@${version}…`);
rmSync(vendor, { recursive: true, force: true });
mkdirSync(vendor, { recursive: true });

// Un `package.json` minimal : sans lui npm remonte chercher celui du dépôt et
// installerait tout le projet.
writeFileSync(
  join(vendor, "package.json"),
  JSON.stringify({ name: "better-vibes-vendor", private: true, version: "0.0.0" }, null, 2)
);

// `shell: true` sur Windows : depuis Node 22, lancer un `.cmd` directement est
// refusé, et `npm` n'existe que sous cette forme.
execFileSync(
  "npm",
  [
    "install",
    "--no-audit",
    "--no-fund",
    "--omit=dev",
    // `optional` écarte les binaires par plateforme du SDK : voir l'en-tête.
    "--omit=optional",
    `${pkgName}@${version}`,
  ],
  { cwd: vendor, stdio: "inherit", shell: process.platform === "win32" }
);

if (!existsSync(target)) {
  console.error(`[vendor] échec : ${target} absent après installation`);
  process.exit(1);
}

// `git apply` avec `--directory` : les chemins du patch sont relatifs à la
// racine du paquet, comme pnpm les écrit. `--verbose` pour lire dans le journal
// de publication quel fichier a été touché ; et un échec ici arrête tout, parce
// qu'un adaptateur non rapiécé est précisément la panne qu'on embarquerait.
if (patch) {
  const pkgDir = join(vendor, "node_modules", pkgName);
  console.log(`[vendor] application de ${patchRel}…`);
  execFileSync(
    "git",
    ["apply", "--verbose", `--directory=${relative(root, pkgDir).split("\\").join("/")}`, patch],
    { cwd: root, stdio: "inherit" }
  );
}
writeFileSync(stamp, wanted);
console.log("[vendor] prêt");
