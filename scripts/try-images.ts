import { imagePaths } from "../src/lib/agentImages.ts";

const cases: [string, string, string[], boolean?][] = [
  ["relative in backticks", "Voilà : `captures/rive2/apres.png`.", ["captures/rive2/apres.png"]],
  ["bare in prose", "rendu dans captures/rive2/avant.png, comparé", ["captures/rive2/avant.png"]],
  [
    "absolute windows",
    "écrit dans C:\\workspace\\rayon\\captures\\a.jpg ok",
    ["C:\\workspace\\rayon\\captures\\a.jpg"],
  ],
  ["spaces in backticks", "`C:\\My Shots\\b c.webp`", ["C:\\My Shots\\b c.webp"]],
  ["markdown image", "![avant](captures/x.png)", ["captures/x.png"]],
  ["markdown image in place", "![avant](captures/x.png) et `captures/y.png`", ["captures/y.png"], true],
  ["markdown link", "[la capture](captures/z.gif)", ["captures/z.gif"]],
  ["bold", "**captures/b.png**", ["captures/b.png"]],
  ["web url ignored", "https://exemple.fr/a/photo.png", []],
  ["file url", "file:///C:/w/a.png", ["C:/w/a.png"]],
  ["no separator ignored", "le logo.png est vieux", []],
  ["dedupe", "`./a/b.png` puis a\\b.png", ["./a/b.png"]],
  ["not an image", "`src/lib/path.ts`", []],
  ["png.ts not an image", "src/x.png.ts", []],
  ["list", "- captures/1.png\n- captures/2.jpeg", ["captures/1.png", "captures/2.jpeg"]],
  ["french quotes glued", "Rendu :\n\n«captures/pics/ru-source-v2.png»\n\nfin", ["captures/pics/ru-source-v2.png"]],
  ["french quotes spaced", "voir « captures/a b.png » ici", ["captures/a b.png"]],
  ["curly quotes", "“captures/c.png”", ["captures/c.png"]],
  ["sentence end", "Capture : captures/fin.png.", ["captures/fin.png"]],
];

let bad = 0;
for (const [name, text, want, inPlace] of cases) {
  const got = imagePaths(text, { inPlace: !!inPlace });
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — ${JSON.stringify(got)}`}`);
}
process.exit(bad ? 1 : 0);
