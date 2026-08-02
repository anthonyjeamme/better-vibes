/**
 * A task's report, extracted from the text of a turn.
 *
 * Isolated here because it is a **pure** function: it takes text, it returns
 * an object. In `tasks.ts` it sat next to Tauri calls, so it couldn't be
 * exercised without a window — and this is exactly the kind of code you want
 * to be able to try on twenty cases in a second.
 */
export interface Report {
  /** What was done. */
  resume: string;
  /** What was seen without being done. Empty is the common case. */
  notes: string;
  /** What is left for you to check yourself. */
  checks: string[];
}

function shape(raw: string): Report | null {
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object") return null;
    return {
      resume: String(p.resume ?? ""),
      notes: String(p.notes ?? ""),
      checks: Array.isArray(p.checks) ? p.checks.map(String) : [],
    };
  } catch {
    return null;
  }
}

/**
 * **We split on the fence, not on the braces.**
 *
 * The first split went from the last `{` to the last `}`. That works as long
 * as no value contains a brace — which is to say never, the moment an agent
 * quotes code, and we ask it precisely to quote the files it touched. The
 * slice started mid-string, `JSON.parse` failed, and everything fell back to
 * prose under “Result”: `notes` and `checks` vanished without a word.
 *
 *
 * Three attempts, from the safest to the most permissive. The old one stays
 * last, so nothing that already worked breaks.
 */
export function parseReport(text: string): Report | null {
  // 1. The last closed ```json block — that's what the prompt asks for.
  const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const found = shape(fenced[i][1]);
    if (found) return found;
  }

  // 2. A fenced block with no language, if it looks like an object.
  const any = [...text.matchAll(/```[a-z]*\s*([\s\S]*?)```/g)];
  for (let i = any.length - 1; i >= 0; i--) {
    if (any[i][1].trim().startsWith("{")) {
      const found = shape(any[i][1]);
      if (found) return found;
    }
  }

  // 3. No fence at all: the old split, which beats nothing.
  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  return shape(text.slice(start, end + 1));
}
