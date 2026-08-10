/**
 * Les deux `SLOTS` disent-ils le même nombre ?
 *
 * `node scripts/check-slots.mjs`
 *
 * **Le bogue qu'il ferme, et il a déjà été livré.** Combien de tâches tournent
 * ensemble est su à deux endroits, parce que les deux doivent répondre
 * séparément : l'atelier tient les places pour de vrai et lui seul peut lancer ;
 * le serveur MCP, lui, doit pouvoir refuser un `task_start` **avant** d'attendre
 * — sinon l'attente expire et il rend « personne ne l'a prise », ce qui est
 * faux.
 *
 * Le jour où l'atelier est passé de une place à deux, le serveur est resté sur
 * une. Il annonçait « une exécution à la fois » et refusait une place libre,
 * sans que rien à l'écran ne l'explique. Personne ne l'a vu pendant deux
 * versions : les deux fichiers ne se lisent jamais ensemble.
 *
 * Deux exemplaires restent le bon choix — passer le nombre par un canal, c'est
 * un canal de plus à tenir pour une constante. Ce qu'il faut, c'est que la
 * dérive fasse du bruit, et c'est tout ce que ce fichier fait.
 */
import { readFileSync } from "node:fs";

/** Où on le lit, et par quelle forme. Le commentaire au-dessus nomme l'autre. */
const SIDES = [
  ["src/windows/Workspace.tsx", /^const SLOTS = (\d+);$/m],
  ["src-tauri/src/mcp.rs", /^const SLOTS: usize = (\d+);$/m],
];

const found = [];
for (const [path, re] of SIDES) {
  const m = re.exec(readFileSync(path, "utf8"));
  if (!m) {
    // Introuvable n'est pas « d'accord ». Une déclaration renommée ou reformatée
    // ferait passer ce contrôle en silence, ce qui est pire que pas de contrôle
    // du tout : on croirait la question réglée.
    console.log(`${path}  déclaration de SLOTS introuvable — forme changée ?`);
    process.exit(1);
  }
  found.push([path, Number(m[1])]);
}

const [[aPath, a], [bPath, b]] = found;
if (a !== b) {
  console.log(`${aPath}  SLOTS = ${a}`);
  console.log(`${bPath}  SLOTS = ${b}`);
  console.log(
    "\nLes deux places ne disent pas le même nombre : le serveur refusera un " +
      "créneau libre, ou promettra une place que l'atelier n'a pas."
  );
  process.exit(1);
}

console.log(`slots ok (${a})`);
