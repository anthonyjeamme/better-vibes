import { mention, parseRefs, resolve } from "../src/lib/refs.ts";

const A = "C:\\workspace\\better-vibes\\.better-vibes\\attachments\\1785749505308-image.png";
const B = "C:\\workspace\\better-vibes\\.better-vibes\\captures\\shot-2.png";
const LOG = "C:\\workspace\\better-vibes\\.better-vibes\\attachments\\1785-paste.txt";
const OUT = "C:\\Users\\tony-\\Desktop\\photo.jpg";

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
 * The loop that matters: what `send` writes must be what the transcript reads.
 *
 * The two sides only meet in the sent message — a mention resolved into a shape
 * `parseRefs` doesn't take back would show a raw Windows path in the bubble,
 * and nothing on the way would have said so.
 */
console.log("\n\n=== written, then read back ===");

const bag = new Map([
  [1, A],
  [2, LOG],
]);
const pathOf = (n: number) => bag.get(n);

const drafts: [string, string][] = [
  ["in the middle", `regarde ${mention(1)} on voit un souci`],
  ["right at the end", `le souci est là : ${mention(1)}`],
  ["with a comma after", `regarde ${mention(1)}, tu vois ?`],
  ["two, one of them text", `${mention(1)} et le log ${mention(2)} vont ensemble`],
  ["in parentheses", `le bouton (${mention(1)}) déborde`],
  ["twice, the same one", `${mention(1)} puis encore ${mention(1)}`],
  ["pointing at nothing", `et ${mention(9)} n'existe pas`],
];

for (const [name, draft] of drafts) {
  const sent = resolve(draft, pathOf);
  const read = parseRefs(sent.text);
  const refs = read.filter((n) => n.kind === "ref");
  const inline = refs.filter((n) => n.kind === "ref" && !n.block).length;
  const expected = (draft.match(/\[#(\d+)\]/g) ?? []).filter((m) =>
    bag.has(Number(m.slice(2, -1)))
  ).length;

  // Counting isn't enough: a reference can be found and still hold the wrong
  // path. Only rebuilding the line and comparing says so.
  const whole =
    read.map((n) => (n.kind === "text" ? n.text : n.path)).join("") ===
    sent.text;
  const ok = refs.length === expected && inline === expected && whole;
  console.log(`\n— ${name} ${ok ? "ok" : "⚠ MISMATCH"}${whole ? "" : " (lossy)"}`);
  console.log(`   used  ${JSON.stringify(sent.used)}`);
  console.log(`   read  ${refs.length} ref(s), ${inline} inline — expected ${expected}`);
  const prose = read
    .map((n) => (n.kind === "text" ? n.text : `«${n.path.slice(-12)}»`))
    .join("");
  console.log(`   back  ${prose}`);
}
