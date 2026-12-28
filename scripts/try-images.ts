import { fixImageLinks, imagePaths } from "../src/lib/agentImages.ts";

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
  ["file url, mac", "![x](file:///Users/a/b.png)", ["/Users/a/b.png"]],
  ["no separator ignored", "le logo.png est vieux", []],
  ["dedupe", "`./a/b.png` puis a\\b.png", ["./a/b.png"]],
  ["not an image", "`src/lib/path.ts`", []],
  ["png.ts not an image", "src/x.png.ts", []],
  ["list", "- captures/1.png\n- captures/2.jpeg", ["captures/1.png", "captures/2.jpeg"]],
  ["french quotes glued", "Rendu :\n\n«captures/pics/ru-source-v2.png»\n\nfin", ["captures/pics/ru-source-v2.png"]],
  ["french quotes spaced", "voir « captures/a b.png » ici", ["captures/a b.png"]],
  ["curly quotes", "“captures/c.png”", ["captures/c.png"]],
  ["markdown image, name only", "![x](foo.png)", ["foo.png"]],
  ["markdown link, name only", "[la capture](foo.png)", ["foo.png"]],
  ["markdown link, path as label", "[captures/z.png](C:\\w\\captures\\z.png)", ["C:\\w\\captures\\z.png"]],
  ["markdown link, dot folder", "[x](.better-vibes/captures/x/foo.png)", [".better-vibes/captures/x/foo.png"]],
  ["markdown link, spaces and parens", "[x](C:\\My Shots\\a (1).png)", ["C:\\My Shots\\a (1).png"]],
  ["markdown link, angle brackets", '![x](<my shots/a.png> "titre")', ["my shots/a.png"]],
  ["markdown link to the web", "[x](https://a.fr/b/c.png)", []],
  ["markdown link, not an image", "[x](docs/spec.md)", []],
  ["clickable image drawn once", "[![x](a/b.png)](a/b.png)", [], true],
  ["encoded and plain are one", "![x](a/b%20c.png) `a/b c.png`", ["a/b%20c.png"]],
  ["name only in code is an example", "`![x](foo.png)`\n\n```md\n![y](bar.png)\n```", []],
  ["sentence end", "Capture : captures/fin.png.", ["captures/fin.png"]],
];

let bad = 0;
for (const [name, text, want, inPlace] of cases) {
  const got = imagePaths(text, { inPlace: !!inPlace });
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — ${JSON.stringify(got)}`}`);
}

/** Ce que le Markdown lira : la barre devant un point n'y survivait pas. */
const fixes: [string, string][] = [
  ["![x](C:\\p\\.better-vibes\\a.png)", "![x](<C:/p/.better-vibes/a.png>)"],
  ["[x](C:\\My Shots\\a (1).png)", "[x](<C:/My Shots/a (1).png>)"],
  ["![x](file:///C:/w/a.png)", "![x](<C:/w/a.png>)"],
  ['![x](foo.png "titre")', '![x](<foo.png> "titre")'],
  ["[![x](a\\b.png)](a\\b.png)", "[![x](<a/b.png>)](<a/b.png>)"],
  ["`![x](a\\b.png)` [y](https://a.fr/b.png) [z](a.md)", "`![x](a\\b.png)` [y](https://a.fr/b.png) [z](a.md)"],
];
for (const [text, want] of fixes) {
  const got = fixImageLinks(text);
  const ok = got === want && fixImageLinks(got) === want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} fix ${text}${ok ? "" : ` — ${got}`}`);
}
process.exit(bad ? 1 : 0);
