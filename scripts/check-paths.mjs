/**
 * Les chemins déclarés dans `domains.json` existent-ils encore ?
 *
 * `node scripts/check-paths.mjs`
 *
 * **Le trou qu'il bouche.** Un domaine porte l'empreinte de sa zone : la liste
 * des fichiers qui lui appartiennent. Cette liste sert à deux choses, et les
 * deux comptent — dire à l'agent où regarder, et décider quelles tâches peuvent
 * tourner ensemble sans se marcher dessus. Or le code bouge, les fichiers se
 * renomment, et rien ne le disait. Mesuré le jour où ceci a été écrit : sur 58
 * chemins déclarés, un pointait dans le vide depuis des semaines.
 *
 * **C'est le seul morceau de contexte écrit à la main qu'une machine puisse
 * contredire**, et c'est pour ça qu'il vaut la peine d'être tenu. Une prose sur
 * une zone se périme sans que rien ne l'annonce ; un chemin, le disque tranche.
 *
 * **On ne vérifie pas la couverture.** Un fichier qu'aucun domaine ne réclame
 * n'est pas une faute : la charte dit que ce qui est partagé appartient à
 * plusieurs zones, et qu'une empreinte n'a pas à être exhaustive. Ici on ne
 * pose qu'une question, celle qui a une réponse : ce qui est nommé existe-t-il ?
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FILE = join(".better-vibes", "domains.json");

if (!existsSync(FILE)) {
  // Un projet sans domaine n'est pas un projet en faute : un domaine se gagne.
  process.exit(0);
}

let file;
try {
  file = JSON.parse(readFileSync(FILE, "utf8"));
} catch (e) {
  console.error(`${FILE} illisible : ${e.message}`);
  process.exit(1);
}

const dead = [];
let seen = 0;

for (const domain of file.domains ?? []) {
  for (const path of domain.paths ?? []) {
    seen++;
    if (!existsSync(path)) dead.push({ id: domain.id, path });
  }
}

if (dead.length) {
  console.error(`${FILE} : ${dead.length} chemin(s) sur ${seen} n'existent plus.`);
  for (const { id, path } of dead) console.error(`  ${id}  ${path}`);
  // La consigne, parce que l'erreur seule laisse le choix entre deux gestes
  // opposés et que l'un des deux est presque toujours le bon.
  console.error(
    "\nLe fichier a bougé ou disparu : corrige le chemin dans domains.json,",
  );
  console.error("ou retire-le si la zone ne le tient plus.");
  process.exit(1);
}

console.log(`domains.json : ${seen} chemins, tous présents.`);
