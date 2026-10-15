/**
 * Lire un vidage de gel, et dire qui attend quoi.
 *
 * `node scripts/lire-gel.mjs [chemin.dmp] [--tous]`
 *
 * **Le trou qu'il bouche.** `watch` écrit un vidage au bout d'une minute de gel
 * depuis le 11 septembre, et sa ligne de journal dit « ouvrir avec WinDbg ou
 * Visual Studio ». Quatre vidages plus tard, aucun n'avait été ouvert : ni
 * WinDbg ni Visual Studio ne sont installés sur le poste, et les installer
 * demande un compte administrateur. Le guetteur produisait donc, fidèlement,
 * des fichiers que personne ne pouvait lire — ce qui revenait au même que de ne
 * rien produire. C'est ce qu'il fallait fermer.
 *
 * **Ce qu'il sait faire.** Un minidump est un format simple : une liste de
 * modules avec leur adresse, une liste de fils avec une copie de leur pile.
 * Cent lignes suffisent à les lire. Ce qu'on ne sait pas faire sans outil, c'est
 * mettre un nom sur une adresse — et `dbghelp.dll`, déjà présente dans
 * `System32`, le fait : voir `scripts/sym-gel.ps1`.
 *
 * **On ne déroule pas la pile, on la balaie.** Dérouler pour de vrai demande
 * les tables de déroulement du binaire, donc un vrai débogueur. On lit à la
 * place chaque mot de la pile et on garde ceux qui tombent dans un module :
 * c'est du bruit mêlé à des vraies adresses de retour, et ça se voit. Mais
 * l'ordre est bon, et c'est tout ce qu'on demandait — la première adresse de
 * `better-vibes.exe` sous le sommet nomme ce qui bloque, et c'est la réponse.
 *
 * **Le `.pdb` doit concorder, et le script s'arrête sinon.** Un `.pdb` d'une
 * autre compilation résout quand même, et répond des noms faux : on lirait une
 * fonction qui n'a rien à voir et on partirait la corriger. Un diagnostic qui
 * ment coûte plus cher que pas de diagnostic.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ICI = dirname(fileURLToPath(import.meta.url));

/** Où le guetteur écrit, et où l'installateur pose l'exécutable. */
const LOGS = join(process.env.LOCALAPPDATA ?? "", "dev.bettervibes.app", "logs");
const EXE = join(process.env.LOCALAPPDATA ?? "", "better-vibes", "better-vibes.exe");
const PDBS = resolve(ICI, "..", "src-tauri", "target", "release");
/** Où `release.ps1` garde l'exécutable et le `.pdb` de chaque version publiée. */
const SYMBOLES = join(process.env.LOCALAPPDATA ?? "", "better-vibes-symboles");

/** Les types de flux du format, ceux dont on se sert. */
const FLUX_FILS = 3;
const FLUX_MODULES = 4;

/** Tailles des enregistrements, telles que Windows les écrit. */
const PAS_MODULE = 108;
const PAS_FIL = 48;

/** Dans un `CONTEXT` x64 : où sont le sommet de pile et le pointeur d'exécution. */
const CTX_RSP = 152;
const CTX_RIP = 248;

/** Au-delà, on décrit le passé lointain du fil, qui n'explique plus rien. */
const MOTS_MAX = 60;

function dernierVidage() {
  const gels = readdirSync(LOGS)
    .filter((n) => n.startsWith("gel-") && n.endsWith(".dmp"))
    .map((n) => join(LOGS, n));
  if (!gels.length) throw new Error(`aucun gel-*.dmp dans ${LOGS}`);
  return gels.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).pop();
}

function ouvrir(chemin) {
  const buf = readFileSync(chemin);
  if (buf.readUInt32LE(0) !== 0x504d444d) throw new Error(`${chemin} n'est pas un minidump`);
  const flux = new Map();
  const n = buf.readUInt32LE(8);
  const dir = buf.readUInt32LE(12);
  for (let i = 0; i < n; i++) {
    const o = dir + i * 12;
    flux.set(buf.readUInt32LE(o), { taille: buf.readUInt32LE(o + 4), rva: buf.readUInt32LE(o + 8) });
  }

  const texte = (rva) => buf.toString("utf16le", rva + 4, rva + 4 + buf.readUInt32LE(rva));
  const fm = flux.get(FLUX_MODULES);
  const modules = [];
  for (let i = 0; i < buf.readUInt32LE(fm.rva); i++) {
    const o = fm.rva + 4 + i * PAS_MODULE;
    modules.push({
      base: buf.readBigUInt64LE(o),
      taille: BigInt(buf.readUInt32LE(o + 8)),
      empreinte: buf.readUInt32LE(o + 16),
      nom: texte(buf.readUInt32LE(o + 20)).split("\\").pop(),
    });
  }

  const ff = flux.get(FLUX_FILS);
  const fils = [];
  for (let i = 0; i < buf.readUInt32LE(ff.rva); i++) {
    const o = ff.rva + 4 + i * PAS_FIL;
    const ctx = buf.readUInt32LE(o + 44);
    fils.push({
      rang: i,
      tid: buf.readUInt32LE(o),
      pileDebut: buf.readBigUInt64LE(o + 24),
      pileTaille: buf.readUInt32LE(o + 32),
      pileRva: buf.readUInt32LE(o + 36),
      rsp: buf.readBigUInt64LE(ctx + CTX_RSP),
      rip: buf.readBigUInt64LE(ctx + CTX_RIP),
    });
  }

  return { buf, modules, fils };
}

/** L'empreinte de compilation que porte l'exécutable posé sur le disque. */
function empreinteDuFichier(chemin) {
  const pe = readFileSync(chemin);
  const entete = pe.readUInt32LE(0x3c);
  return pe.readUInt32LE(entete + 8);
}

/**
 * Rendre lisible un nom Rust.
 *
 * `dbghelp` sait défaire les noms du compilateur C++, pas ceux de Rust : il
 * rend `ZN3tao...17h3bf00...E`, où le nom qu'on cherche est découpé en morceaux
 * précédés de leur longueur. Sans ça, la ligne qui explique le gel est
 * illisible, et c'est la seule qu'on vienne lire.
 */
const ECHAPPES = {
  $SP$: "@", $BP$: "*", $RF$: "&", $LT$: "<", $GT$: ">", $LP$: "(", $RP$: ")",
  $C$: ",", $u20$: " ", $u27$: "'", $u5b$: "[", $u5d$: "]", $u7b$: "{", $u7d$: "}",
  $u3b$: ";", $u2b$: "+", $u22$: '"', $u7e$: "~",
};

function demangle(nom) {
  const m = nom.match(/^_?ZN(.+?)E(?=$|[+ @.])/);
  if (!m) return nom;
  const morceaux = [];
  let reste = m[1];
  while (reste) {
    const n = reste.match(/^(\d+)/);
    if (!n) break;
    const taille = Number(n[1]);
    morceaux.push(reste.slice(n[1].length, n[1].length + taille));
    reste = reste.slice(n[1].length + taille);
  }
  // Le dernier morceau est l'empreinte que le compilateur ajoute : `17h…`.
  if (/^h[0-9a-f]+$/.test(morceaux.at(-1) ?? "")) morceaux.pop();
  const clair = morceaux
    .join("::")
    .replace(/\$[A-Za-z0-9]+\$/g, (e) => ECHAPPES[e] ?? e)
    .replaceAll("..", "::");
  return clair + nom.slice(m[0].length);
}

/**
 * Quel fil est celui de l'interface.
 *
 * Le premier de la liste l'est presque toujours — c'est l'ordre du système —
 * mais « presque » ne suffit pas pour une phrase de diagnostic. On compte donc
 * les modules de fenêtrage sur chaque pile : le fil qui tient la boucle de
 * messages en a des dizaines, les autres aucun.
 */
const FENETRAGE = new Set(["user32.dll", "win32u.dll", "comctl32.dll"]);

function main() {
  const args = process.argv.slice(2);
  const tous = args.includes("--tous");
  const chemin = args.find((a) => !a.startsWith("--")) ?? dernierVidage();

  const { buf, modules, fils } = ouvrir(chemin);
  const chez = (a) => modules.find((m) => a >= m.base && a < m.base + m.taille) ?? null;
  const exe = modules.find((m) => m.nom === "better-vibes.exe");
  if (!exe) throw new Error("better-vibes.exe absent de la liste des modules");

  // Les versions gardées par `release.ps1` d'abord : elles ont leur `.pdb` à
  // coup sûr. L'exécutable installé ne sert qu'en dernier recours, et il n'est
  // le bon que tant qu'aucune mise à jour n'est passée depuis le gel.
  const candidats = [
    ...(existsSync(SYMBOLES) ? readdirSync(SYMBOLES) : []).map((v) => ({
      exe: join(SYMBOLES, v, "better-vibes.exe"),
      pdbs: join(SYMBOLES, v),
    })),
    { exe: EXE, pdbs: PDBS },
  ].filter((c) => existsSync(c.exe));
  const source = candidats.find((c) => empreinteDuFichier(c.exe) === exe.empreinte);
  if (!source) {
    console.error(
      `Aucun exécutable connu ne vient de la compilation du vidage (${exe.empreinte.toString(16)}).\n` +
        `Cherché : ${candidats.map((c) => c.exe).join(", ") || "rien"}\n` +
        `Les noms de fonctions seraient faux. Rien à lire ici.`,
    );
    process.exit(1);
  }

  // Chaque pile, balayée une fois : on garde les mots qui tombent dans un module.
  for (const f of fils) {
    f.cadres = [{ adresse: f.rip, sommet: true }];
    const haut = Number(f.rsp - f.pileDebut);
    for (let o = haut > 0 ? haut : 0; o + 8 <= f.pileTaille; o += 8) {
      const v = buf.readBigUInt64LE(f.pileRva + o);
      if (!chez(v)) continue;
      f.cadres.push({ adresse: v });
      if (f.cadres.length > MOTS_MAX) break;
    }
    f.fenetrage = f.cadres.filter((c) => FENETRAGE.has(chez(c.adresse)?.nom)).length;
  }

  const interface_ = fils.reduce((a, b) => (b.fenetrage > a.fenetrage ? b : a));

  // Un seul appel par paquet : démarrer PowerShell coûte plus que la résolution.
  const aNommer = [
    ...new Set(
      (tous ? fils : [interface_])
        .flatMap((f) => f.cadres)
        .map((c) => c.adresse)
        .filter((a) => a >= exe.base && a < exe.base + exe.taille)
        .map((a) => a.toString(16)),
    ),
  ];
  const noms = new Map();
  let pdb = "";
  let concorde = "";
  for (let i = 0; i < aNommer.length; i += 60) {
    const sortie = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(ICI, "sym-gel.ps1").replaceAll("\\", "/"),
        "-Exe",
        source.exe.replaceAll("\\", "/"),
        "-SymPath",
        source.pdbs.replaceAll("\\", "/"),
        "-Base",
        exe.base.toString(16),
        "-Size",
        exe.taille.toString(16),
        "-Addrs",
        aNommer.slice(i, i + 60).join(","),
      ],
      { encoding: "utf8", maxBuffer: 1 << 26 },
    );
    for (const ligne of sortie.split(/\r?\n/)) {
      if (ligne.startsWith("PDB ")) pdb = ligne.slice(4).trim();
      else if (ligne.startsWith("CONCORDE ")) concorde = ligne.slice(9).trim();
      else if (ligne.startsWith("ERREUR")) throw new Error(ligne);
      const m = ligne.match(/^0x([0-9a-f]+) (.*)$/);
      if (m) noms.set(m[1], m[2]);
    }
  }
  if (concorde === "non") {
    console.error(`${pdb} ne correspond pas à l'exécutable du vidage. Les noms seraient faux.`);
    process.exit(1);
  }

  const nommer = (a) => {
    const m = chez(a);
    if (!m) return `0x${a.toString(16)}`;
    if (m === exe) return demangle(noms.get(a.toString(16)) ?? `better-vibes.exe+0x${(a - m.base).toString(16)}`);
    return `${m.nom}+0x${(a - m.base).toString(16)}`;
  };

  console.log(`${chemin}`);
  console.log(`  ${fils.length} fils, ${modules.length} modules, symboles : ${pdb.replaceAll("/", "\\") || "aucun"}`);
  for (const f of tous ? fils : [interface_]) {
    const quoi = f === interface_ ? " — le fil de l'interface" : "";
    console.log(`\nfil #${f.rang} (tid ${f.tid})${quoi}`);
    for (const [i, c] of f.cadres.entries()) {
      console.log(`  ${c.sommet ? "RIP" : String(i).padStart(3)} ${nommer(c.adresse)}`);
    }
  }
}

main();
