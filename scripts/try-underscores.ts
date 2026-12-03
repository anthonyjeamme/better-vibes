import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkKeepUnderscores from "../src/lib/underscores.ts";

/** Les noms à soulignés s'affichent entiers ; les étoiles soulignent encore. */
const cases: [string, string][] = [
  ["STATIC_MAPS_TOKEN_PREVIOUS", "<p>STATIC_MAPS_TOKEN_PREVIOUS</p>"],
  ["voir __init__.py", "<p>voir __init__.py</p>"],
  ["_private et __dirname__", "<p>_private et __dirname__</p>"],
  ["un *mot* et **deux**", "<p>un <em>mot</em> et <strong>deux</strong></p>"],
  ["**gras avec __init__**", "<p><strong>gras avec __init__</strong></p>"],
];

let bad = 0;
for (const [src, want] of cases) {
  const got = renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkKeepUnderscores] }, src)
  );
  if (got !== want) {
    bad++;
    console.log(`✗ ${src}\n  attendu ${want}\n  obtenu  ${got}`);
  }
}
if (bad) process.exit(1);
console.log(`underscores : ${cases.length} cas`);
