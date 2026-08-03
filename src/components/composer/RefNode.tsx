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

export type SerializedRefNode = Spread<
  { path: string },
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

  static getType(): string {
    return "ref";
  }

  static clone(node: RefNode): RefNode {
    return new RefNode(node.__path, node.__key);
  }

  constructor(path: string, key?: NodeKey) {
    super(key);
    this.__path = path;
  }

  static importJSON(json: SerializedRefNode): RefNode {
    return $createRefNode(json.path).updateFromJSON(json);
  }

  updateFromJSON(json: LexicalUpdateJSON<SerializedRefNode>): this {
    return super.updateFromJSON(json);
  }

  exportJSON(): SerializedRefNode {
    return { ...super.exportJSON(), path: this.__path };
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

  decorate(): JSX.Element {
    return <Chip nodeKey={this.__key} path={this.__path} />;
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
function Chip({ nodeKey, path }: { nodeKey: NodeKey; path: string }) {
  const [editor] = useLexicalComposerContext();
  return (
    <Ref
      path={path}
      block={false}
      onRemove={() =>
        editor.update(() => {
          $getNodeByKey(nodeKey)?.remove();
        })
      }
    />
  );
}

export function $createRefNode(path: string): RefNode {
  return new RefNode(path);
}

export function $isRefNode(node: unknown): node is RefNode {
  return node instanceof RefNode;
}
