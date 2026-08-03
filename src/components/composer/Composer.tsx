import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $insertNodes,
  $isDecoratorNode,
  $isElementNode,
  $isLineBreakNode,
  $isTextNode,
  COMMAND_PRIORITY_LOW,
  KEY_DOWN_COMMAND,
  PASTE_COMMAND,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type RootNode,
} from "lexical";
import getClassName from "../../lib/classname";
import { BlobNode, $createBlobNode, $isBlobNode } from "./BlobNode";
import { RefNode, $createRefNode, $isRefNode } from "./RefNode";
import styles from "./Composer.module.scss";

const cn = getClassName(styles);

/** What the field can be asked to do from outside. */
export interface ComposerHandle {
  /** Name an attachment where the caret is. */
  insertRef: (path: string) => void;
  /** Dictation, and anything else that writes for you. */
  insertText: (text: string) => void;
  /** Replaces everything — choosing a command from the list. */
  setText: (text: string) => void;
  /** A folded wall of text, at the caret. */
  insertBlob: (path: string, body: string) => void;
  clear: () => void;
  focus: () => void;
  /** The message as it would go out, and the files it already names. */
  read: () => { text: string; used: string[] };
}

/**
 * The message under construction, walked node by node.
 *
 * Deliberately **not** `root.getTextContent()`: that one puts its own blank
 * lines between blocks, and what we produce here is a wire format — the exact
 * string the agent receives. It has to be ours, and predictable.
 */
function drain(root: RootNode): { text: string; used: string[] } {
  const used: string[] = [];
  const out: string[] = [];

  const walk = (node: LexicalNode, top: boolean) => {
    if ($isRefNode(node) || $isBlobNode(node)) {
      const p = node.getPath();
      if (!used.includes(p)) used.push(p);
      // A folded wall takes its line: it is a block, and gluing it to the end
      // of a sentence would make the path unreadable in the transcript.
      out.push($isBlobNode(node) ? `\n${p}\n` : p);
      return;
    }
    if ($isTextNode(node)) return void out.push(node.getTextContent());
    if ($isLineBreakNode(node)) return void out.push("\n");
    if ($isDecoratorNode(node)) return;
    if ($isElementNode(node)) {
      const kids = node.getChildren();
      kids.forEach((k) => walk(k, false));
      // Between two paragraphs, one newline. Two would read as a deliberate
      // blank line in the message, which it isn't.
      if (top) out.push("\n");
    }
  };

  root.getChildren().forEach((n) => walk(n, true));
  return { text: out.join("").replace(/\n+$/, ""), used };
}

/**
 * Everything that isn't the editor itself: keys, paste, the outside handle.
 *
 * A child of `LexicalComposer` because that is the only place the editor
 * exists. Splitting it out also keeps the tree above readable — the plugins
 * read as a list of what this field knows how to do.
 */
function Wiring({
  handle,
  onText,
  onSend,
  onKey,
  onFiles,
  onBlob,
  onLeave,
  blobAt,
}: {
  handle: Ref<ComposerHandle>;
  onText: (text: string) => void;
  onSend: () => void;
  /** A key the surrounding screen wants first — the command list. True eats it. */
  onKey: (e: KeyboardEvent) => boolean;
  /** Files pasted. Writes them, and returns where they landed. */
  onFiles: (files: File[]) => Promise<string[]>;
  /** A paste too big for the field. Returns the path it was filed under. */
  onBlob: (body: string) => Promise<string>;
  /** The state, on the way out: the draft has to survive the tab going away. */
  onLeave: (state: string) => void;
  /** Above this many lines or characters, a paste becomes a block. */
  blobAt: { lines: number; chars: number };
}) {
  const [editor] = useLexicalComposerContext();

  /**
   * The callbacks, held rather than watched.
   *
   * `onKey` closes over the command list, which changes on every keystroke. In
   * an effect's dependencies that meant unregistering and re-registering the
   * key and paste handlers at each letter — for behaviour that never varies.
   * Held in a box updated during the render, the handlers are registered once
   * and always read the current one.
   */
  const cb = useRef({ onText, onSend, onKey, onFiles, onBlob, blobAt });
  cb.current = { onText, onSend, onKey, onFiles, onBlob, blobAt };

  useImperativeHandle(handle, () => ({
    insertRef: (path) =>
      editor.update(() => {
        $insertNodes([$createRefNode(path), $createTextNode(" ")]);
      }),
    insertText: (text) =>
      editor.update(() => {
        $insertNodes([$createTextNode(text)]);
      }),
    setText: (text) =>
      editor.update(() => {
        const p = $createParagraphNode();
        p.append($createTextNode(text));
        $getRoot().clear().append(p);
        p.selectEnd();
      }),
    insertBlob: (path, body) =>
      editor.update(() => {
        $insertNodes([$createBlobNode(path, body), $createParagraphNode()]);
      }),
    clear: () =>
      editor.update(() => {
        $getRoot().clear().append($createParagraphNode());
      }),
    focus: () => editor.focus(),
    read: () => editor.getEditorState().read(() => drain($getRoot())),
  }));

  // What is written, in plain text, for the command list above the field.
  useEffect(
    () =>
      editor.registerUpdateListener(
        ({ editorState }: { editorState: EditorState }) => {
          cb.current.onText(editorState.read(() => drain($getRoot()).text));
        }
      ),
    [editor]
  );

  /**
   * **The draft is serialised only on the way out.**
   *
   * A hidden thread has no editor — that's what keeps ten open tabs from
   * holding ten of them. So the state has to be handed back when it
   * disappears, and only then: doing it on every keystroke would re-serialise
   * a pasted wall of text at every letter typed beside it.
   */
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => {
    return () => {
      leave.current(JSON.stringify(editor.getEditorState().toJSON()));
    };
  }, [editor]);

  useEffect(
    () =>
      editor.registerCommand(
        KEY_DOWN_COMMAND,
        (e: KeyboardEvent) => {
          // **Never while composing.** On a French keyboard, `^` then `e` goes
          // through a composition, and Enter validates the accent. Sending
          // there would post the message in the middle of a word.
          if (editor.isComposing()) return false;
          if (cb.current.onKey(e)) {
            e.preventDefault();
            return true;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            cb.current.onSend();
            return true;
          }
          return false;
        },
        COMMAND_PRIORITY_LOW
      ),
    [editor]
  );

  useEffect(
    () =>
      editor.registerCommand(
        PASTE_COMMAND,
        (payload: ClipboardEvent | InputEvent | KeyboardEvent) => {
          const data = (payload as ClipboardEvent).clipboardData;
          if (!data) return false;

          const files = Array.from(data.files);
          if (files.length > 0) {
            // **At the caret, not in the row.** You had just written “look at
            // this image:” — the place you pasted it *is* what you meant. The
            // row is for what arrives without a caret: a drop, a file picker.
            void cb.current.onFiles(files).then((paths) => {
              if (paths.length === 0) return;
              editor.update(() => {
                $insertNodes(
                  paths.flatMap((p) => [$createRefNode(p), $createTextNode(" ")])
                );
              });
            });
            return true;
          }

          const body = data.getData("text/plain");
          if (!body) return false;
          // Below the threshold nothing changes: a paste that read well in the
          // field must keep landing in the field.
          const { lines, chars } = cb.current.blobAt;
          if (body.split("\n").length <= lines && body.length <= chars) {
            return false;
          }
          void cb.current.onBlob(body).then((path) => {
            editor.update(() => {
              // The disk refused: we've already swallowed the paste, so we hand
              // it back rather than lose it.
              $insertNodes(
                path
                  ? [$createBlobNode(path, body), $createParagraphNode()]
                  : [$createTextNode(body)]
              );
            });
          });
          return true;
        },
        COMMAND_PRIORITY_LOW
      ),
    [editor]
  );

  return null;
}

/**
 * The field you write in.
 *
 * It was a `textarea`, and the mention it carried was the text `[#1]`. That
 * worked and survived anything, but it looked like punctuation, half of it
 * could be deleted, and a folded block was out of reach — a mirrored overlay
 * can recolour text, never resize it.
 *
 * So: real nodes. An attachment is a chip you delete in one stroke; a pasted
 * wall is a block that opens where it sits. What we keep from the `textarea`,
 * and would have had to rebuild by hand on a bare `contenteditable`, is undo,
 * selection, and above all **composition** — the dead keys of a French
 * keyboard, which is where hand-rolled editors die.
 */
export default function Composer({
  handle,
  initial,
  placeholder,
  disabled = false,
  onText,
  onSend,
  onKey,
  onFiles,
  onBlob,
  onLeave,
  blobAt,
}: {
  handle: Ref<ComposerHandle>;
  /** A serialised state to reopen, when coming back to a tab. */
  initial: string | null;
  placeholder: string;
  disabled?: boolean;
  onText: (text: string) => void;
  onSend: () => void;
  onKey: (e: KeyboardEvent) => boolean;
  onFiles: (files: File[]) => Promise<string[]>;
  onBlob: (body: string) => Promise<string>;
  onLeave: (state: string) => void;
  blobAt: { lines: number; chars: number };
}) {
  return (
    <LexicalComposer
      initialConfig={{
        namespace: "composer",
        nodes: [RefNode, BlobNode],
        editable: !disabled,
        editorState: initial,
        // Nothing formats here: the theme only names what we style ourselves.
        theme: { paragraph: styles.paragraph },
        // A broken editor must not take the window with it. It says so in the
        // console and the field goes on: losing a draft is bad, losing the
        // whole screen is worse.
        onError: (e: Error) => console.error(e),
      }}
    >
      <PlainTextPlugin
        contentEditable={
          <ContentEditable
            {...cn("input")}
            aria-placeholder={placeholder}
            placeholder={<div {...cn("placeholder")}>{placeholder}</div>}
          />
        }
        ErrorBoundary={LexicalErrorBoundary}
      />
      <HistoryPlugin />
      <Wiring
        handle={handle}
        onText={onText}
        onSend={onSend}
        onKey={onKey}
        onFiles={onFiles}
        onBlob={onBlob}
        onLeave={onLeave}
        blobAt={blobAt}
      />
    </LexicalComposer>
  );
}

export type { LexicalEditor };
