/**
 * Le compte rendu d'une tâche, extrait du texte d'un tour.
 *
 * Isolé ici parce que c'est une fonction **pure** : elle prend du texte, elle
 * rend un objet. Dans `tasks.ts` elle voisinait des appels Tauri, donc on ne
 * pouvait pas l'exercer sans une fenêtre — et c'est exactement le genre de code
 * qu'on veut pouvoir éprouver sur vingt cas en une seconde.
 */
export interface Report {
  /** Ce qui a été fait. */
  resume: string;
  /** Ce qui a été vu sans être fait. Vide est le cas courant. */
  notes: string;
  /** Ce qu'il reste à vérifier soi-même. */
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
 * **On découpe sur la clôture, pas sur les accolades.**
 *
 * Le premier découpage allait du dernier `{` au dernier `}`. Ça marche tant
 * qu'aucune valeur ne contient d'accolade — c'est-à-dire jamais, dès qu'un
 * agent cite du code, et on lui demande précisément de citer les fichiers
 * touchés. La tranche démarrait au milieu d'une chaîne, `JSON.parse` échouait,
 * et tout retombait en prose dans « Rendu » : `notes` et `checks`
 * disparaissaient sans un mot.
 *
 * Trois tentatives, de la plus sûre à la plus permissive. L'ancienne reste en
 * dernier, pour ne rien casser de ce qui marchait déjà.
 */
export function parseReport(text: string): Report | null {
  // 1. Le dernier bloc ```json fermé — c'est ce que le prompt demande.
  const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const found = shape(fenced[i][1]);
    if (found) return found;
  }

  // 2. Un bloc clôturé sans langue, s'il ressemble à un objet.
  const any = [...text.matchAll(/```[a-z]*\s*([\s\S]*?)```/g)];
  for (let i = any.length - 1; i >= 0; i--) {
    if (any[i][1].trim().startsWith("{")) {
      const found = shape(any[i][1]);
      if (found) return found;
    }
  }

  // 3. Faute de clôture : l'ancien découpage, qui vaut mieux que rien.
  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  return shape(text.slice(start, end + 1));
}
