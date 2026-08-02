/**
 * Read and rewrite an environment file **without damaging it**.
 *
 * The trap every `.env` editor falls into: split into pairs, then
 * re-serialise. Comments disappear, the order changes, so do the blank lines
 * that separated the sections — and you've destroyed a file you had only just
 * opened to change one value.
 *
 * Hence the principle held here: **we keep the original lines and only touch
 * the ones we change.** An untouched key comes back out byte for byte,
 * quotes and spacing included.
 */

export interface Row {
  key: string;
  value: string;
  /** The original line, `-1` for a key we've just added. */
  at: number;
  /** Commented out in the file: present, but inactive. */
  off: boolean;
}

/** `FOO=bar`, `export FOO=bar`, `# FOO=bar` — and nothing else. */
const LINE = /^(\s*)(#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/**
 * Quotes belong to the format, not to the value.
 *
 * We strip them for display and put them back on write **only when needed**:
 * rewriting `FOO="bar"` as `FOO=bar` would be a change nobody asked for.
 *
 */
function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
    return v.slice(1, -1);
  }
  return v;
}

function quote(value: string, original?: string): string {
  // What was quoted stays quoted: we don't reformat in passing.
  const kept = original?.trim();
  const was = kept && kept.length >= 2 && (kept[0] === '"' || kept[0] === "'");
  const needs = /[\s#'"]/.test(value) || value === "";
  if (!was && !needs) return value;
  return `"${value.replace(/(["\\])/g, "\\$1")}"`;
}

export function parse(text: string): Row[] {
  const rows: Row[] = [];
  text.split(/\r?\n/).forEach((line, at) => {
    const m = LINE.exec(line);
    if (!m) return;
    rows.push({
      key: m[3],
      value: unquote(m[4]),
      at,
      off: Boolean(m[2]),
    });
  });
  return rows;
}

/**
 * Rewrites the text from the modified rows.
 *
 * Three cases, and only one touches the existing file:
 *
 *  - a **changed** key replaces its line, keeping its indentation, its
 *    `export` and its quotes if it had any;
 *  - a **removed** key makes its line disappear;
 *  - an **added** key goes at the end, never in the middle.
 *
 * Everything else — comments, blank lines, syntax we don't understand — comes
 * back out as it was, in place.
 */
export function serialise(text: string, rows: Row[]): string {
  const lines = text.split(/\r?\n/);
  const byLine = new Map(rows.filter((r) => r.at >= 0).map((r) => [r.at, r]));

  const out = lines
    .map((line, at) => {
      const m = LINE.exec(line);
      if (!m) return line;
      const row = byLine.get(at);
      // No longer in the list: the key was removed.
      if (!row) return null;

      const indent = m[1];
      const hadExport = /^\s*(?:#\s*)?export\s+/.test(line);
      const head = `${indent}${row.off ? "# " : ""}${hadExport ? "export " : ""}`;

      // **Value unchanged: we re-emit the original right-hand side, byte for
      // byte.** Trying to reproduce its quotes is reformatting — a round trip
      // with no modification turned `FOO='x'` into `FOO="x"`, and so invented
      // a modified line in git for a file we had only opened.
      const rhs =
        unquote(m[4]) === row.value ? m[4] : quote(row.value, m[4]);
      return `${head}${row.key}=${rhs}`;
    })
    .filter((l): l is string => l !== null);

  const added = rows.filter((r) => r.at < 0);
  if (added.length > 0) {
    // A blank separating line, unless the file already ends with one.
    if (out.length > 0 && out[out.length - 1].trim() !== "") out.push("");
    for (const r of added) {
      out.push(`${r.off ? "# " : ""}${r.key}=${quote(r.value)}`);
    }
  }

  const joined = out.join("\n");
  // A text file ends with a newline. Not putting it back would show a
  // modification in git on every save.
  return joined.endsWith("\n") || joined === "" ? joined : `${joined}\n`;
}
