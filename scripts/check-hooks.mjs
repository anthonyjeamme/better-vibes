/**
 * A hook after an early return is a crash, and nothing sees it coming.
 *
 * React counts the hooks of each render and demands the same number every time.
 * A `useState` placed below an `if (…) return` doesn't exist while that branch
 * is taken, then appears once it isn't — and React replaces the whole screen
 * with a stack trace. TypeScript says nothing, the build succeeds, and it ships.
 *
 * It has already cost three times here: the tab row, the workshop's lens, and
 * the record opened from a conversation — the last one in a published version.
 * Hence this check, in the build rather than in a memory.
 *
 * The rule it applies is deliberately narrow: a hook call at the top level of a
 * function body (two spaces), after a `return` at that same level. That's the
 * shape of the mistake. Nested hooks, or hooks inside a callback, are none of
 * its business — and it has never reported anything but real cases.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const HOOK = /\buse[A-Z]\w*\s*\(/;
const RETURN = /^ {2}(return|if \(.*\) return)\b/;
/** `if (…) {` au premier niveau : ce qu'il y a dedans peut sortir. */
const GUARD_OPEN = /^ {2}if \(.*\{\s*$/;
const GUARD_SHUT = /^ {2}\}/;
const NESTED_RETURN = /^ {4}return\b/;
const FUNCTION = /^(export default function|export function|function|const \w+ = \()/;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const found = [];
for (const file of walk("src").filter((f) => /\.tsx?$/.test(f))) {
  const lines = readFileSync(file, "utf8").split("\n");
  let ret = null;
  /** Dans un `if (…) {` de premier niveau : un `return` y est une sortie. */
  let inGuard = false;
  lines.forEach((line, i) => {
    if (FUNCTION.test(line)) {
      ret = null;
      inGuard = false;
    } else if (GUARD_OPEN.test(line)) inGuard = true;
    else if (GUARD_SHUT.test(line)) inGuard = false;
    else if (RETURN.test(line)) ret = i + 1;
    else if (inGuard && NESTED_RETURN.test(line)) ret = i + 1;
    else if (
      ret &&
      line.startsWith("  ") &&
      HOOK.test(line) &&
      !/^\s*(\*|\/\/)/.test(line)
    ) {
      found.push({ file, line: i + 1, ret, code: line.trim() });
      ret = null;
    }
  });
}

if (found.length) {
  console.error("\nHook appelé après un retour anticipé — React refusera de rendre :\n");
  for (const f of found) {
    console.error(`  ${f.file}:${f.line}  (le retour est ligne ${f.ret})`);
    console.error(`    ${f.code}\n`);
  }
  console.error("Remonte-le au-dessus du retour, avec les autres hooks.\n");
  process.exit(1);
}
