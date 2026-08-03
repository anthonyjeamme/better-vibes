import { useState } from "react";
import { DecoratorNode, $createTextNode, $getNodeByKey } from "lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ChevronRight, CornerDownLeft, FileText, X } from "lucide-react";
import type {
  LexicalUpdateJSON,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from "lexical";
import type { JSX } from "react";
import getClassName from "../../lib/classname";
import { useT } from "../../i18n";
import styles from "./Composer.module.scss";

const cn = getClassName(styles);

export type SerializedBlobNode = Spread<
  { path: string; body: string },
  SerializedLexicalNode
>;

/**
 * A wall of pasted text, folded where you pasted it.
 *
 * This is the block the mirror could never do, and the reason we went to a real
 * editor: it takes one line in the flow, it opens, and it sits **at its place
 * in the message** rather than in a row off to the side. “Here is the log:
 * <block> and here's what I think of it” is one gesture again.
 *
 * It holds its text as well as its path. Not for the sending — the agent gets
 * the path and reads the disk, which is the whole point of filing it — but so
 * that opening it, and putting it back, cost nothing.
 */
export class BlobNode extends DecoratorNode<JSX.Element> {
  __path: string;
  __body: string;

  static getType(): string {
    return "blob";
  }

  static clone(node: BlobNode): BlobNode {
    return new BlobNode(node.__path, node.__body, node.__key);
  }

  constructor(path: string, body: string, key?: NodeKey) {
    super(key);
    this.__path = path;
    this.__body = body;
  }

  static importJSON(json: SerializedBlobNode): BlobNode {
    return $createBlobNode(json.path, json.body).updateFromJSON(json);
  }

  updateFromJSON(json: LexicalUpdateJSON<SerializedBlobNode>): this {
    return super.updateFromJSON(json);
  }

  exportJSON(): SerializedBlobNode {
    return { ...super.exportJSON(), path: this.__path, body: this.__body };
  }

  createDOM(): HTMLElement {
    return document.createElement("div");
  }

  updateDOM(): false {
    return false;
  }

  isInline(): false {
    return false;
  }

  isKeyboardSelectable(): boolean {
    return true;
  }

  /** The path, like any attachment: the wall itself is on disk. */
  getTextContent(): string {
    return this.__path;
  }

  getPath(): string {
    return this.__path;
  }

  decorate(): JSX.Element {
    return <Blob nodeKey={this.__key} body={this.__body} />;
  }
}

/**
 * The folded block itself.
 *
 * The header says what it is and how big — the two things you check before
 * deciding whether to look. Opening is a rendering, not a change: the message
 * is the same either way.
 */
function Blob({ nodeKey, body }: { nodeKey: NodeKey; body: string }) {
  const [editor] = useLexicalComposerContext();
  const [open, setOpen] = useState(false);
  const t = useT();

  const lines = body.split("\n");
  const head = lines.find((l) => l.trim())?.trim().slice(0, 60) ?? "";

  const act = (what: "expand" | "remove") =>
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (!node) return;
      // Putting it back replaces the block with its text, **where the block
      // was**. That's what makes the interception undoable rather than merely
      // regrettable.
      if (what === "expand") node.replace($createTextNode(body));
      else node.remove();
    });

  return (
    <div {...cn("blob")} contentEditable={false}>
      <div {...cn("blobHead")}>
        <button {...cn("blobOpen")} onClick={() => setOpen((v) => !v)}>
          <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
          <FileText size={12} strokeWidth={1.75} />
          <span {...cn("blobWhat")}>{t("conversation.pasted")}</span>
          <span {...cn("blobCount")}>
            {t("conversation.lines", { n: String(lines.length) })}
          </span>
          {!open && head && <span {...cn("blobHint")}>{head}</span>}
        </button>
        <button
          {...cn("blobAct")}
          title={t("conversation.expand")}
          onClick={() => act("expand")}
        >
          <CornerDownLeft size={12} strokeWidth={1.75} />
        </button>
        <button
          {...cn("blobAct")}
          title={t("conversation.detach")}
          onClick={() => act("remove")}
        >
          <X size={12} strokeWidth={2} />
        </button>
      </div>
      {open && <pre {...cn("blobBody")}>{body}</pre>}
    </div>
  );
}

export function $createBlobNode(path: string, body: string): BlobNode {
  return new BlobNode(path, body);
}

export function $isBlobNode(node: unknown): node is BlobNode {
  return node instanceof BlobNode;
}
