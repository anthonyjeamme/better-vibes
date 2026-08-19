import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isRootNode,
  $isTextNode,
  $parseSerializedNode,
  type LexicalEditor,
  type LexicalNode,
  type RootNode,
  type TextNode,
} from "lexical";

/**
 * Les gestes de l'éditeur de code, sur les lignes.
 *
 * Couper une ligne sans la sélectionner, la remonter d'un cran, décaler ce
 * qu'on vient de sélectionner : ce sont des réflexes, pas des fonctions qu'on
 * va chercher. Quelqu'un qui range ses notes les tape sans y penser, et un
 * champ qui ne les connaît pas oblige à sélectionner à la souris ce qu'on
 * savait déjà faire au clavier.
 *
 * **Le problème, c'est que « une ligne » n'existe pas dans le document.** Une
 * note rouverte est faite de paragraphes — c'est ce que `setDoc` reconstruit
 * depuis le fichier. Une note qu'on vient de taper est faite d'un seul
 * paragraphe traversé de sauts de ligne — c'est ce que fait Entrée dans un
 * éditeur en texte brut. Et un collage mélange les deux. Trois formes pour la
 * même chose à l'écran.
 *
 * On ne code donc pas les trois : on les ramène à une seule. `$flatten` remonte
 * chaque saut de ligne au rang de séparateur de paragraphe, après quoi **une
 * ligne est un enfant de la racine**, sans exception. La conversion ne change
 * rien à ce qui est enregistré — `drain` comme `harvest` rendent exactement un
 * `\n` pour un saut comme pour une fin de paragraphe — et rien à ce qu'on voit,
 * les paragraphes n'ayant pas de marge ici.
 */

/**
 * Une ligne, un enfant de la racine.
 *
 * Sans effet sur un document déjà à plat : les opérations peuvent l'appeler
 * sans se demander qui l'a fait avant elles.
 */
export function $flatten(root: RootNode): void {
  for (const child of root.getChildren()) {
    if (!$isElementNode(child)) continue;
    // Le paragraphe qui reçoit la suite. Il change à chaque saut rencontré, et
    // ce qui vient après part dans le nouveau.
    let host = child;
    for (const kid of child.getChildren()) {
      if ($isLineBreakNode(kid)) {
        const next = $createParagraphNode();
        host.insertAfter(next, false);
        kid.remove();
        host = next;
      } else if (host !== child) {
        host.append(kid);
      }
    }
  }
}

/** Le rang de la ligne où se trouve un bout de la sélection, -1 s'il est ailleurs. */
function rankOf(node: LexicalNode, root: RootNode, offset: number): number {
  // Une sélection posée sur la racine elle-même désigne ses enfants par
  // l'index : c'est le cas d'un document vide, ou d'un bloc pris en entier.
  if ($isRootNode(node)) {
    return Math.min(offset, Math.max(0, root.getChildrenSize() - 1));
  }
  let n: LexicalNode = node;
  for (;;) {
    const parent = n.getParent();
    if (!parent || $isRootNode(parent)) break;
    n = parent;
  }
  const key = n.getKey();
  return root.getChildren().findIndex((c) => c.getKey() === key);
}

/** De quelle ligne à quelle ligne va la sélection. */
function $span(root: RootNode): { from: number; to: number } | null {
  const sel = $getSelection();
  if (!$isRangeSelection(sel)) return null;
  const a = rankOf(sel.anchor.getNode(), root, sel.anchor.offset);
  const b = rankOf(sel.focus.getNode(), root, sel.focus.offset);
  if (a < 0 || b < 0) return null;
  return { from: Math.min(a, b), to: Math.max(a, b) };
}

/**
 * Déplacer les lignes couvertes par la sélection, d'un cran.
 *
 * **On déplace la ligne d'à côté, pas la sélection.** Le résultat est le même à
 * l'écran, mais les lignes sélectionnées gardent leurs nœuds : le curseur les
 * suit tout seul, sans qu'on ait à le replacer — et replacer un curseur au
 * milieu d'un déplacement est exactement là où ce genre de raccourci devient
 * pénible.
 */
export function $moveLines(dir: -1 | 1): void {
  const root = $getRoot();
  $flatten(root);
  const span = $span(root);
  if (!span) return;
  const kids = root.getChildren();
  const other = dir < 0 ? span.from - 1 : span.to + 1;
  // Au bord, rien. Ne pas boucler est une réponse, et c'est celle de tous les
  // éditeurs.
  if (other < 0 || other >= kids.length) return;
  if (dir < 0) kids[span.to].insertAfter(kids[other], false);
  else kids[span.from].insertBefore(kids[other], false);
}

/**
 * Un nœud et tout ce qu'il porte, en neuf.
 *
 * **Par la sérialisation, et pas par `clone`** : celui de Lexical rend un
 * jumeau qui porte la *même* clé — c'est sa mécanique interne de mutation, pas
 * une copie. Reconstruire à la main, à l'inverse, obligerait ce fichier à
 * connaître les puces, les blocs repliés et tout ce qu'on ajoutera après ;
 * `$parseSerializedNode` passe par le registre de l'éditeur, donc ce qu'il sait
 * afficher, il sait le copier.
 *
 * **La descente est à nous.** `exportJSON` ne sérialise que le nœud : les
 * enfants sont ajoutés par le parcours de Lexical, pas par la méthode. Sans
 * cette récursion, dupliquer une ligne rendait une ligne vide — ce que le test
 * a dit tout de suite.
 */
function $copyOf(node: LexicalNode): LexicalNode {
  const copy = $parseSerializedNode(node.exportJSON());
  if ($isElementNode(node) && $isElementNode(copy)) {
    for (const kid of node.getChildren()) copy.append($copyOf(kid));
  }
  return copy;
}

/**
 * Dupliquer les lignes couvertes par la sélection, au-dessus ou en dessous.
 *
 * Les originaux ne bougent pas : le curseur reste où il était, sans qu'on ait à
 * le replacer.
 */
export function $dupLines(dir: -1 | 1): void {
  const root = $getRoot();
  $flatten(root);
  const span = $span(root);
  if (!span) return;
  const kids = root.getChildren();
  const copies = kids.slice(span.from, span.to + 1).map($copyOf);
  if (dir < 0) {
    // Chacune juste avant la première : elles s'empilent dans l'ordre.
    for (const copy of copies) kids[span.from].insertBefore(copy, false);
    return;
  }
  let anchor: LexicalNode = kids[span.to];
  for (const copy of copies) {
    anchor.insertAfter(copy, false);
    anchor = copy;
  }
}

/** Le texte de la ligne du curseur. Ne retire rien. */
export function $lineText(): string | null {
  const root = $getRoot();
  $flatten(root);
  const span = $span(root);
  if (!span) return null;
  return root.getChildren()[span.from]?.getTextContent() ?? null;
}

/** Retire la ligne du curseur, et pose le curseur sur celle qui prend sa place. */
export function $dropLine(): void {
  const root = $getRoot();
  // Comme les autres, et pour la même raison : le rang d'une ligne n'est le
  // rang d'un enfant de la racine qu'une fois le document à plat. C'était la
  // seule opération du fichier à compter sur quelqu'un d'autre pour l'avoir
  // fait — sur un document en sauts de ligne, appelée seule, elle retirait le
  // paragraphe entier au lieu d'une ligne.
  $flatten(root);
  const span = $span(root);
  if (!span) return;
  root.getChildren()[span.from]?.remove();
  // Une racine sans enfant fait lever `setEditorState` au remontage : il reste
  // toujours une ligne, quitte à ce qu'elle soit vide.
  if (root.getChildrenSize() === 0) {
    const empty = $createParagraphNode();
    root.append(empty);
    empty.selectStart();
    return;
  }
  const now = root.getChildren()[Math.min(span.from, root.getChildrenSize() - 1)];
  if ($isElementNode(now)) now.selectStart();
}

/**
 * Une tabulation, ici, vaut **deux espaces**.
 *
 * Pas un vrai caractère de tabulation : la note part en markdown dans le dépôt
 * (`notedoc`), et là-bas une tabulation en début de ligne ouvre un bloc de code
 * — ce qu'on voulait dire était « ce point appartient à celui du dessus ».
 * Deux, et pas quatre, pour la même raison : à quatre espaces markdown bascule
 * aussi en bloc de code, alors que deux sont exactement ce qu'attend une puce
 * imbriquée.
 */
const PAD = "  ";

/**
 * Le curseur suit le texte qu'on décale sous lui.
 *
 * `setTextContent` ne touche pas à la sélection — elle reste au même rang de
 * caractère, donc deux crans à gauche de là où elle était. Sans ce recalage, une
 * sélection de trois lignes rétrécissait à chaque Tab et le troisième appui ne
 * décalait plus que deux lignes.
 */
function $slide(node: TextNode, by: number): void {
  const sel = $getSelection();
  if (!$isRangeSelection(sel)) return;
  for (const point of [sel.anchor, sel.focus]) {
    if (point.type !== "text" || point.key !== node.getKey()) continue;
    point.set(point.key, Math.max(0, point.offset + by), "text");
  }
}

/**
 * Décaler une ligne d'un cran, dans un sens ou dans l'autre.
 *
 * **Une ligne vide reste vide.** Un éditeur de code y poserait l'indentation
 * courante ; ici deux espaces seuls en fin de ligne sont un retour à la ligne
 * forcé en markdown — on écrirait dans le fichier quelque chose que personne n'a
 * tapé.
 *
 * En sortant, on retire ce qu'on trouve jusqu'à un cran : une vraie tabulation
 * venue d'ailleurs compte pour un cran entier, et une ligne décalée d'un seul
 * espace revient au bord plutôt que de ne pas bouger.
 */
function $slideLine(line: LexicalNode, dir: -1 | 1): void {
  if (!$isElementNode(line)) return;
  const first = line.getFirstChild();
  if (dir > 0) {
    if (!first) return;
    if (!$isTextNode(first)) {
      // Une ligne qui commence par une référence ou une image : l'indentation
      // se pose devant, dans un nœud à elle.
      first.insertBefore($createTextNode(PAD), false);
      return;
    }
    first.setTextContent(PAD + first.getTextContent());
    $slide(first, PAD.length);
    return;
  }
  if (!$isTextNode(first)) return;
  const text = first.getTextContent();
  let cut = 0;
  if (text.startsWith("\t")) cut = 1;
  else while (cut < PAD.length && text[cut] === " ") cut++;
  if (cut === 0) return;
  // Un nœud de texte vidé n'a pas à être retiré à la main : Lexical normalise
  // les nœuds de texte salis en fin de mise à jour et efface les vides.
  first.setTextContent(text.slice(cut));
  $slide(first, -cut);
}

/** Décaler toutes les lignes que couvre la sélection. */
export function $slideLines(dir: -1 | 1): void {
  const root = $getRoot();
  $flatten(root);
  const span = $span(root);
  if (!span) return;
  const kids = root.getChildren();
  for (let i = span.from; i <= span.to; i++) {
    if (kids[i]) $slideLine(kids[i], dir);
  }
}

/**
 * Les raccourcis de ligne. Rend `true` si la touche a été consommée.
 *
 * Ctrl+X **sur une sélection vide** coupe la ligne entière : c'est la
 * convention, et sans elle la touche ne fait rien du tout à cet endroit — on ne
 * retire donc aucun comportement, on remplit un vide. Avec une sélection, on ne
 * touche à rien : un couper ordinaire est un couper ordinaire.
 *
 * **On est déjà dans une mise à jour, et il faut y écrire directement.**
 * Lexical exécute les écouteurs de commande à l'intérieur d'une mise à jour
 * (`triggerCommandListeners`), et `editor.update()` appelé là-dedans ne
 * s'exécute pas : il s'empile pour la fin de celle en cours
 * (`updateEditor` : « if (editor._updating) »). Une version précédente écrivait
 * le texte de la ligne depuis un `editor.update()` puis le relisait à la ligne
 * suivante — donc toujours vide, donc `false` rendu à chaque fois, et le
 * raccourci ne coupait rien tout en mettant le document à plat au passage. Les
 * fonctions en `$` s'appellent d'ici sans emballage : c'est ce que leur préfixe
 * promet, et c'est ce qui les rend synchrones.
 *
 * Le seul `editor.update()` qui reste est celui du retrait, et il est correct :
 * il part d'une promesse, donc hors de toute mise à jour.
 */
export function lineKeys(editor: LexicalEditor, e: KeyboardEvent): boolean {
  /**
   * Tab indente, Maj+Tab désindente.
   *
   * **La touche ne doit pas sortir du champ.** Par défaut le navigateur s'en
   * sert pour passer au contrôle suivant : au milieu d'une note, taper Tab
   * emportait le curseur ailleurs et laissait la phrase en plan. Personne ne
   * demande à changer de champ en écrivant.
   *
   * Le curseur seul insère au curseur, comme partout : c'est le geste d'une
   * personne qui veut aligner ce qu'elle est en train de taper. Dès qu'il y a
   * une sélection, ce sont les **lignes** qu'elle couvre qui se décalent — y
   * compris à l'intérieur d'une seule ligne, là où un éditeur de code
   * remplacerait le texte sélectionné par une tabulation. Dans une note, ce
   * remplacement efface une phrase pour un geste qui prétendait la ranger.
   *
   * Maj+Tab passe toujours par les lignes : sans sélection il n'y a rien à
   * retirer au curseur, c'est le bord de la ligne qu'on vise.
   */
  if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const sel = $getSelection();
    if (!$isRangeSelection(sel)) return false;
    if (!e.shiftKey && sel.isCollapsed()) sel.insertText(PAD);
    else $slideLines(e.shiftKey ? -1 : 1);
    return true;
  }

  if (
    e.altKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    (e.key === "ArrowUp" || e.key === "ArrowDown")
  ) {
    // Maj duplique, sans Maj déplace : les deux gestes se lisent l'un dans
    // l'autre, et c'est ce qui les rend faciles à retenir.
    const dir = e.key === "ArrowUp" ? -1 : 1;
    if (e.shiftKey) $dupLines(dir);
    else $moveLines(dir);
    return true;
  }

  if (
    (e.ctrlKey || e.metaKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === "x"
  ) {
    // Une sélection, si petite soit-elle, et la touche ne nous appartient pas.
    // On rend `false` **avant** de toucher au document : le couper ordinaire
    // est celui du navigateur, et une mise à plat faite pour rien salirait le
    // brouillon à chaque frappe.
    const sel = $getSelection();
    if (!$isRangeSelection(sel) || !sel.isCollapsed()) return false;

    const text = $lineText();
    if (text === null) return false;

    /**
     * **Copier d'abord, retirer ensuite.**
     *
     * Un couper qui n'écrit rien dans le presse-papiers est une perte sèche :
     * la ligne a disparu de l'écran et n'est nulle part. On enchaîne donc sur
     * l'écriture plutôt que de la lancer à côté — si elle échoue, la note est
     * intacte et on n'a rien à rattraper.
     */
    void navigator.clipboard.writeText(`${text}\n`).then(() => {
      editor.update(() => $dropLine());
    });
    return true;
  }

  return false;
}
