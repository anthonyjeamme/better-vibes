import { splitLinks } from "../src/lib/links.ts";

const cases: [string, string[]][] = [
  ["rien ici", []],
  ["Boris a écrit\n\nhttps://exemple.fr/t/b?task=1", ["https://exemple.fr/t/b?task=1"]],
  ["va sur https://a.fr, puis https://b.fr/x.", ["https://a.fr", "https://b.fr/x"]],
  ["(voir https://a.fr/x).", ["https://a.fr/x"]],
  ["https://a.fr/Foo_(bar)", ["https://a.fr/Foo_(bar)"]],
  ["« https://a.fr »", ["https://a.fr"]],
  ["javascript:alert(1) et file:///c:/x", []],
];
let bad = 0;
for (const [text, want] of cases) {
  const parts = splitLinks(text);
  const got = parts.flatMap((p) => p.href ?? []);
  const ok = got.join("|") === want.join("|") && parts.map((p) => p.text).join("") === text;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${JSON.stringify(text)}${ok ? "" : ` → ${got.join(" | ")}`}`);
}
if (bad) process.exit(1);
