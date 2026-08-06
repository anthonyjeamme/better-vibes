import { parseRefs } from "../src/lib/refs.ts";

const A = "C:\\workspace\\better-vibes\\.better-vibes\\attachments\\1785749505308-image.png";
const B = "C:\\workspace\\better-vibes\\.better-vibes\\captures\\shot-2.png";
const LOG = "C:\\workspace\\better-vibes\\.better-vibes\\attachments\\1785-paste.txt";
const OUT = "C:\\Users\\tony-\\Desktop\\photo.jpg";
/** Un dossier à espaces, qui est la norme sous Windows et non l'exception. */
const SPACED =
  "C:\\My Projects\\better vibes\\.better-vibes\\attachments\\1785-image.png";
/** Le même, hors du projet : seul sur sa ligne, ça suffit (voir `keeps`). */
const SPACED_OUT = "C:\\My Projects\\Screen Shots\\photo.jpg";

const cases: [string, string][] = [
  ["appended, one", `corrige le bouton\n${A}`],
  ["appended, two", `corrige\n${A}\n${B}`],
  ["outside the project, own line", `regarde\n${OUT}`],
  ["inline", `regarde sur ${A} on voit un souci`],
  ["inline, comma right after", `regarde ${A}, tu vois ?`],
  ["inline, non-image", `le log est là ${LOG} — lis-le`],
  ["a path in prose is not a ref", `regarde src/lib/path.ts et dis-moi`],
  ["a relative image in prose stays text", `le fichier assets/logo.png est vieux`],
  ["nothing at all", `salut, ça va ?`],
  ["only the path", A],
  ["spaces in the folder, own line", SPACED],
  ["spaces, outside the project, own line", SPACED_OUT],
  ["spaces, inline", `regarde ${SPACED} en haut`],
  ["an image URL stays text", `https://exemple.fr/photo.png`],
  ["a sentence ending on a path stays text", `voici la capture ${OUT}`],
];

for (const [name, text] of cases) {
  console.log(`\n— ${name}`);
  for (const n of parseRefs(text)) {
    if (n.kind === "text") console.log(`   text  ${JSON.stringify(n.text)}`);
    else console.log(`   ref   ${n.block ? "block " : "inline"} ${n.path}`);
  }
  // What we render must never lose a character of what was written.
  const back = parseRefs(text)
    .map((n) => (n.kind === "text" ? n.text : n.path))
    .join("");
  if (back !== text) console.log(`   ⚠ LOSSY\n     was ${JSON.stringify(text)}\n     got ${JSON.stringify(back)}`);
}

/*
 * The loop that matters: what the field emits must be what the transcript
 * reads.
 *
 * The two only ever meet in the sent message. `drain()` in the composer walks
 * the document and concatenates — text, then a path, then text — so a message
 * that names an attachment is exactly the strings below. If `parseRefs` doesn't
 * take one of these shapes back, the bubble shows eighty characters of Windows
 * path and nothing on the way said so.
 *
 * Rebuilt here rather than imported: `drain` needs a document, and a document
 * needs a window. The **shape** it produces is what has to be pinned down, and
 * that is a string.
 */
console.log("\n\n=== emitted by the field, then read back ===");

const sent: [string, string, number][] = [
  ["named mid-sentence", `regarde ${A} on voit un souci`, 1],
  ["named at the very end", `le souci est là : ${A}`, 1],
  ["a comma right after", `regarde ${A}, tu vois ?`, 1],
  ["in parentheses", `le bouton (${A}) déborde`, 1],
  ["two in one line", `${A} et le log ${LOG} vont ensemble`, 2],
  ["twice, the same one", `${A} puis encore ${A}`, 2],
  ["a block on its own line", `voilà le log :\n\n${LOG}\n\net donc ?`, 1],
  ["named, plus one appended", `regarde ${A} stp\n${B}`, 2],
  ["a folder with spaces, named mid-sentence", `regarde ${SPACED} on voit`, 1],
  ["a folder with spaces, at the very end", `le souci est là : ${SPACED}`, 1],
  ["a folder with spaces, comma right after", `regarde ${SPACED}, tu vois ?`, 1],
  ["a folder with spaces, appended on its line", `corrige ça\n${SPACED}`, 1],
  ["two, one of them spaced", `${SPACED} et ${A} ensemble`, 2],
  // Ce qui ne doit PAS bouger : sans ces trois-là, la fusion se paierait en
  // phrases avalées.
  ["an image URL alone on its line is not a file", `https://exemple.fr/photo.png`, 0],
  ["a sentence that ends on a path is a sentence", `voici la capture ${OUT}`, 0],
  ["a relative folder in prose stays prose", `le dossier .better-vibes/ il y a shot.png`, 0],
];

let bad = 0;
for (const [name, text, expected] of sent) {
  const read = parseRefs(text);
  const refs = read.filter((n) => n.kind === "ref");
  // Counting isn't enough: a reference can be found and still hold the wrong
  // path. Only rebuilding the line and comparing says so — it is what caught
  // the opening bracket being swallowed into the path.
  const whole =
    read.map((n) => (n.kind === "text" ? n.text : n.path)).join("") === text;
  const ok = refs.length === expected && whole;
  if (!ok) bad++;
  console.log(`\n— ${name} ${ok ? "ok" : "⚠ MISMATCH"}${whole ? "" : " (lossy)"}`);
  console.log(
    `   ${refs.length} ref(s), expected ${expected} · ` +
      read
        .map((n) => (n.kind === "text" ? n.text : `«${n.path.slice(-12)}»`))
        .join("")
        .replace(/\n/g, "⏎")
  );
}

console.log(`\n${bad === 0 ? "tout passe" : `${bad} cas en échec`}`);
process.exit(bad === 0 ? 0 : 1);
