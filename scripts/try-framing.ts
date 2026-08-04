import { parseFraming } from "../src/lib/framing.ts";

const brief = (f: ReturnType<typeof parseFraming>) =>
  f === null
    ? "null"
    : `grasp=${JSON.stringify(f.grasp)} touch=${JSON.stringify(f.touch)} proof=${JSON.stringify(f.proof)} unsure=${JSON.stringify(f.unsure)}`;

const cases: [name: string, input: string, want: string][] = [
  [
    "le cas nominal",
    'Voici ce que je comprends.\n\n```json\n{"grasp": "Corriger le débordement du bouton.", "touch": ["src/Btn.tsx", "src/Btn.module.scss"], "proof": "pnpm build, puis regarder à 375 px", "unsure": ""}\n```',
    'grasp="Corriger le débordement du bouton." touch=["src/Btn.tsx","src/Btn.module.scss"] proof="pnpm build, puis regarder à 375 px" unsure=""',
  ],
  [
    // Le piège de `report.ts`, rejoué : on cite des fichiers, donc des accolades
    // finissent dans les valeurs.
    "des accolades dans une valeur",
    '```json\n{"grasp": "Le sélecteur {hover} déborde", "touch": ["a.css"], "proof": "npm test", "unsure": ""}\n```',
    'grasp="Le sélecteur {hover} déborde" touch=["a.css"] proof="npm test" unsure=""',
  ],
  [
    "un doute exprimé",
    '```json\n{"grasp": "Ajouter un mode révision.", "touch": [], "proof": "à l\'œil", "unsure": "Faut-il aussi couvrir l\'éditeur bureau ?"}\n```',
    'grasp="Ajouter un mode révision." touch=[] proof="à l\'œil" unsure="Faut-il aussi couvrir l\'éditeur bureau ?"',
  ],
  [
    "deux blocs : on prend le dernier",
    '```json\n{"grasp": "premier jet", "touch": [], "proof": "", "unsure": ""}\n```\nJe me reprends.\n```json\n{"grasp": "le bon", "touch": ["x.ts"], "proof": "tests", "unsure": ""}\n```',
    'grasp="le bon" touch=["x.ts"] proof="tests" unsure=""',
  ],
  [
    "bloc sans langue",
    '```\n{"grasp": "compris", "touch": [], "proof": "", "unsure": ""}\n```',
    'grasp="compris" touch=[] proof="" unsure=""',
  ],
  [
    "sans clôture du tout",
    'Je pense que : {"grasp": "compris", "touch": [], "proof": "", "unsure": ""}',
    'grasp="compris" touch=[] proof="" unsure=""',
  ],
  [
    "champs manquants : on complète, on ne refuse pas",
    '```json\n{"grasp": "juste ça"}\n```',
    'grasp="juste ça" touch=[] proof="" unsure=""',
  ],
  [
    // Sans reformulation il n'y a rien à valider : mieux vaut rendre null et
    // laisser l'appelant traiter l'échec que de présenter un écran vide.
    "sans reformulation, on refuse",
    '```json\n{"touch": ["a.ts"], "proof": "tests", "unsure": ""}\n```',
    "null",
  ],
  ["reformulation vide, on refuse aussi", '```json\n{"grasp": "   "}\n```', "null"],
  ["que de la prose", "J'ai lu le code et je pense que c'est faisable.", "null"],
  ["vide", "", "null"],
  [
    "un tableau de fichiers avec des nombres dedans",
    '```json\n{"grasp": "ok", "touch": ["a.ts", 42], "proof": "", "unsure": ""}\n```',
    'grasp="ok" touch=["a.ts","42"] proof="" unsure=""',
  ],
];

let bad = 0;
for (const [name, input, want] of cases) {
  const got = brief(parseFraming(input));
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAUX"} ${name}`);
  if (!ok) console.log(`     attendu ${want}\n     obtenu  ${got}`);
}

console.log(`\n${bad === 0 ? "tout passe" : `${bad} cas en échec`}`);
process.exit(bad === 0 ? 0 : 1);
