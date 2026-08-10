/**
 * Les bancs d'essai, tous, d'un seul appel.
 *
 * `node scripts/try-all.mjs`
 *
 * **Le manque qu'il comble.** Six fichiers `try-*.ts` existaient, chacun
 * exerçant un module de `lib/` et sortant en code non nul quand il échoue —
 * exactement ce qu'il faut pour être vérifié par une machine. Et rien ne les
 * appelait. Ils étaient écrits, justes, silencieux : le travail avait été fait,
 * il ne manquait que la ligne qui le fait compter.
 *
 * **Par balayage du dossier, pas par une liste.** Une liste de six noms est une
 * septième chose à tenir à jour, et le jour où on l'oublie, le banc écrit ce
 * matin-là ne tourne jamais — on retomberait dans le trou qu'on est en train de
 * boucher. Ce qui s'appelle `try-*.ts` est un banc d'essai, et ça suffit.
 *
 * **`--experimental-strip-types` plutôt qu'un lanceur TypeScript.** Node 22 sait
 * effacer les annotations lui-même. Ajouter une dépendance pour ça, c'est cent
 * paquets de plus dans un arbre que la revue reproche déjà de ne pas être
 * reproductible, pour une fonction qu'on a sous la main.
 */
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const DIR = "scripts";

const benches = readdirSync(DIR)
  .filter((n) => n.startsWith("try-") && n.endsWith(".ts"))
  .sort();

if (benches.length === 0) {
  // Zéro banc n'est pas une réussite : c'est un dossier qu'on ne lit plus, ou
  // une convention de nom qui a bougé sans que personne le remarque.
  console.log("aucun banc d'essai trouvé — la convention try-*.ts a-t-elle changé ?");
  process.exit(1);
}

const failed = [];
for (const name of benches) {
  // La sortie n'est reprise que sur un échec : six bancs qui passent, c'est six
  // lignes, et personne ne relit deux cents lignes de « ok » — c'est comme ça
  // qu'on cesse de lire une sortie de vérification.
  const r = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(DIR, name)],
    { encoding: "utf8" }
  );
  const ok = r.status === 0;
  console.log(`${ok ? "  ok" : "ÉCHEC"}  ${name}`);
  if (!ok) {
    failed.push(name);
    process.stdout.write(`${r.stdout ?? ""}${r.stderr ?? ""}\n`);
  }
}

console.log(
  failed.length === 0
    ? `\n${benches.length} banc(s) d'essai, tout passe`
    : `\n${failed.length} banc(s) en échec : ${failed.join(", ")}`
);
process.exit(failed.length === 0 ? 0 : 1);
