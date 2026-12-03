/**
 * Les `_` restent des `_`.
 *
 * Ce qu'un agent écrit est plein d'identifiants : `__init__.py`,
 * `_private`, `__dirname`. Markdown y voit de l'italique ou du gras, et le nom
 * s'affiche amputé — `init.py` en gras. Un agent souligne avec `*` et `**` ;
 * le `_` chez lui est presque toujours un nom. On rend donc au texte ce que
 * l'analyse a pris pour une emphase **par soulignés**, et seulement celle-là.
 *
 * Copié tel quel dans `mobile/src/underscores.ts` : l'appli du téléphone est
 * un paquet à part, qui n'importe rien d'ici.
 */
type Node = {
  type: string;
  value?: string;
  children?: Node[];
  position?: { start: { offset?: number } };
};

export default function remarkKeepUnderscores() {
  return (tree: Node, file: { value: unknown }) => {
    const src = String(file.value ?? "");
    const walk = (node: Node) => {
      if (!node.children) return;
      const out: Node[] = [];
      for (const child of node.children) {
        walk(child);
        const at = child.position?.start.offset;
        const byUnderscore =
          (child.type === "emphasis" || child.type === "strong") &&
          at !== undefined &&
          src[at] === "_";
        if (!byUnderscore) {
          out.push(child);
          continue;
        }
        const mark = child.type === "strong" ? "__" : "_";
        out.push({ type: "text", value: mark }, ...(child.children ?? []), {
          type: "text",
          value: mark,
        });
      }
      node.children = out;
    };
    walk(tree);
  };
}
