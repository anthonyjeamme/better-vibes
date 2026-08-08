import { DecoratorNode, $getNodeByKey } from "lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type {
  LexicalUpdateJSON,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from "lexical";
import type { JSX } from "react";
import Ref from "../Ref";
import { whatIs } from "../../lib/refable";
import { openTask } from "../../store/openTask";
import { openConversation } from "../../store/openConversation";
import { openDoc } from "../../store/openDoc";

export type SerializedRefNode = Spread<
  { path: string; label?: string },
  SerializedLexicalNode
>;

/**
 * An attachment named **inside** the message being written.
 *
 * The whole reason the field stopped being a `textarea`. Before, the mention was
 * the text `[#1]`: it worked, it survived anything, and it looked like
 * punctuation. Here it is a node — one `Backspace` takes it whole, it can't be
 * half-deleted, and it shows the picture it designates while you write.
 *
 * **It carries a path and nothing else.** No number, no label: those were
 * needed to point at a row from inside a string. A node points at itself.
 */
export class RefNode extends DecoratorNode<JSX.Element> {
  __path: string;
  /**
   * Ce qu'on lit à la place du nom de fichier, quand il y a mieux à lire.
   *
   * Une pièce jointe se nomme d'elle-même : `capture.png` dit ce que c'est.
   * Une tâche non — `20260803120001.md` ne dit rien, et c'est précisément le
   * reproche qu'on avait fait aux identifiants affichés bruts. Le libellé
   * voyage donc avec la référence, du menu jusqu'au fichier et retour.
   */
  __label: string;

  static getType(): string {
    return "ref";
  }

  static clone(node: RefNode): RefNode {
    return new RefNode(node.__path, node.__label, node.__key);
  }

  constructor(path: string, label = "", key?: NodeKey) {
    super(key);
    this.__path = path;
    this.__label = label;
  }

  static importJSON(json: SerializedRefNode): RefNode {
    return $createRefNode(json.path, json.label).updateFromJSON(json);
  }

  updateFromJSON(json: LexicalUpdateJSON<SerializedRefNode>): this {
    return super.updateFromJSON(json);
  }

  exportJSON(): SerializedRefNode {
    return {
      ...super.exportJSON(),
      path: this.__path,
      ...(this.__label ? { label: this.__label } : {}),
    };
  }

  createDOM(): HTMLElement {
    const span = document.createElement("span");
    /**
     * **`inline-flex`, and not `inline-block`.**
     *
     * An `inline-block` is shrink-to-fit, and a shrink-to-fit box whose child
     * asks for `max-width: 100%` is a cycle: the percentage refers to the very
     * width being computed. The browser resolved it by taking the whole line —
     * a 150-pixel chip sat in a 223-pixel wrapper, and the extra frame you
     * could see was that wrapper, not a border.
     *
     * `inline-flex` sizes on its child and opens no line box of its own, so
     * nothing is left over above and below it either.
     */
    span.style.display = "inline-flex";
    span.style.verticalAlign = "middle";
    // **Not editable, and that's what makes it one object.** Without it the
    // caret walks into the pill, a backspace nibbles at it, and you end up with
    // half a chip — exactly the failure `[#1]` had, brought back into a richer
    // field.
    span.contentEditable = "false";
    return span;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): true {
    return true;
  }

  /** Selectable with the arrow keys, so it can be deleted without the mouse. */
  isKeyboardSelectable(): boolean {
    return true;
  }

  /**
   * What it becomes in the sent message.
   *
   * The agent reads the disk: the path, in place, is the whole point of having
   * put the chip there. This is also what `getTextContent()` gives the rest of
   * Lexical, so nothing else has to know this node exists.
   */
  getTextContent(): string {
    return this.__path;
  }

  getPath(): string {
    return this.__path;
  }

  getLabel(): string {
    return this.__label;
  }

  decorate(): JSX.Element {
    return <Chip nodeKey={this.__key} path={this.__path} label={this.__label} />;
  }
}

/**
 * The chip, able to take itself out.
 *
 * A component rather than a bare `<Ref>` because removing needs the editor, and
 * the editor is only reachable from a hook. It removes **itself** by key: the
 * node it was made from may have been cloned since — Lexical states are
 * immutable — and holding the instance would delete a stale one.
 */
function Chip({
  nodeKey,
  path,
  label,
}: {
  nodeKey: NodeKey;
  path: string;
  label?: string;
}) {
  const [editor] = useLexicalComposerContext();
  // Ce que la puce désigne décide de ce qu'un clic fait — et cette lecture-là
  // vit dans `refable`, avec l'écriture qui lui correspond.
  const what = whatIs(path);
  return (
    <Ref
      path={path}
      label={label}
      onOpen={
        what?.kind === "task"
          ? () => openTask(what.id)
          : what?.kind === "conversation"
            ? () => openConversation(what.id)
            : what?.kind === "document"
              ? () => openDoc(what.id)
              : undefined
      }
      block={false}
      onRemove={() =>
        editor.update(() => {
          $getNodeByKey(nodeKey)?.remove();
        })
      }
    />
  );
}

export function $createRefNode(path: string, label = ""): RefNode {
  return new RefNode(path, label);
}

export function $isRefNode(node: unknown): node is RefNode {
  return node instanceof RefNode;
}
