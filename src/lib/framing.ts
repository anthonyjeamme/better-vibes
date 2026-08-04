/**
 * Le cadrage rendu par l'agent, extrait du texte d'un tour.
 *
 * Isolé ici parce que c'est une fonction **pure** : elle prend du texte, elle
 * rend un objet. Même raison que `report.ts` — c'est exactement le genre de
 * code qu'on veut pouvoir essayer sur vingt cas en une seconde, sans fenêtre.
 *
 * Et le même format de sortie, volontairement : un bloc ```json en fin de
 * réponse. Deux formats à extraire, ce serait deux analyseurs à tenir d'accord.
 */

export interface Framing {
  /** Ce qu'il a compris de la demande, reformulé. */
  grasp: string;
  /** Les fichiers qu'il compte toucher. Une prédiction, pas une promesse. */
  touch: string[];
  /** Comment il prouvera que c'est juste : une commande, ou quoi regarder. */
  proof: string;
  /** Ce dont il n'est pas sûr. Vide est le cas normal. */
  unsure: string;
}

function shape(raw: string): Framing | null {
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object") return null;
    // Le seul champ dont l'absence rend le reste inutile : sans reformulation,
    // il n'y a rien à valider.
    if (typeof p.grasp !== "string" || !p.grasp.trim()) return null;
    return {
      grasp: String(p.grasp),
      touch: Array.isArray(p.touch) ? p.touch.map(String) : [],
      proof: typeof p.proof === "string" ? p.proof : "",
      unsure: typeof p.unsure === "string" ? p.unsure : "",
    };
  } catch {
    return null;
  }
}

/**
 * **On découpe sur la clôture, pas sur les accolades.**
 *
 * La même leçon que pour le compte rendu : dès qu'une valeur contient une
 * accolade — et on demande justement de citer des fichiers — un découpage du
 * dernier `{` au dernier `}` part au milieu d'une chaîne.
 *
 * Trois tentatives, de la plus sûre à la plus permissive.
 */
export function parseFraming(text: string): Framing | null {
  const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const found = shape(fenced[i][1]);
    if (found) return found;
  }

  const any = [...text.matchAll(/```[a-z]*\s*([\s\S]*?)```/g)];
  for (let i = any.length - 1; i >= 0; i--) {
    if (any[i][1].trim().startsWith("{")) {
      const found = shape(any[i][1]);
      if (found) return found;
    }
  }

  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  return shape(text.slice(start, end + 1));
}

/**
 * Le tour qui précède l'exécution : lire, comprendre, ne rien écrire.
 *
 * L'interdit est répété trois fois et de trois manières, parce que c'est la
 * seule chose qui distingue ce tour du suivant — et qu'un agent à qui l'on
 * donne une tâche a une pente naturelle très forte vers l'écriture.
 */
export function framePrompt(request: string): string {
  return `${request}

---
**N'écris rien. Ce tour est en lecture seule.**

Tu ne modifies aucun fichier, tu ne crées rien, tu ne lances aucune commande qui
change quoi que ce soit. Tu lis ce qu'il faut pour comprendre, et tu t'arrêtes.
Quelqu'un — peut-être toi au tour suivant — exécutera après validation.

Termine ta réponse par un bloc \`\`\`json contenant exactement :

{"grasp": "…", "touch": ["…"], "proof": "…", "unsure": "…"}

- \`grasp\` : **ce que tu as compris**, reformulé avec tes mots. Deux ou trois phrases. Pas « j'ai bien compris qu'il faut faire X » — dis ce que tu vas faire et pourquoi c'est ce qui est demandé. C'est le seul endroit où un malentendu se voit avant de coûter.
- \`touch\` : **les fichiers que tu comptes toucher**, en chemins relatifs. Une prédiction, pas une promesse : personne ne t'arrêtera si tu en touches un autre. Liste vide si tu ne peux vraiment pas savoir, mais cherche avant de renoncer.
- \`proof\` : **comment tu montreras que c'est juste**. Une commande qui doit passer au vert, ou ce qu'il faut regarder à l'écran et ce qu'on doit y voir. Pas « je testerai » : dis quoi.
- \`unsure\` : **ce dont tu n'es pas sûr**, s'il y a quelque chose. Une question précise, pas une réserve de principe. Chaîne vide est le cas normal — mais une tâche remplie de doutes doit le dire ici plutôt que de partir au hasard : elle reviendra en question au lieu de partir en travaux.`;
}
