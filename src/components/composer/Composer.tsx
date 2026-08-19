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
  $getSelection,
  $insertNodes,
  $isRangeSelection,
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
import { boldly, type Part } from "../../lib/notedoc";
import { LINK } from "../../lib/browser";
import { BlobNode, $createBlobNode, $isBlobNode } from "./BlobNode";
import { RefNode, $createRefNode, $isRefNode } from "./RefNode";
import { lineKeys } from "./lines";
import styles from "./Composer.module.scss";

const cn = getClassName(styles);

/**
 * Un brouillon qu'on peut vraiment rouvrir, ou rien.
 *
 * La ceinture, après les bretelles de `onLeave`. Un état mis de côté par une
 * version précédente, par un autre chemin, ou par un bogue que nous n'avons pas
 * encore vu, ne doit pas pouvoir faire tomber l'écran : `setEditorState` lève
 * sur une racine sans enfant, et cette exception-là traverse tout React.
 *
 * On préfère perdre un brouillon que la fenêtre.
 */
function usable(initial: string | null): string | null {
  if (!initial) return null;
  try {
    const root = (JSON.parse(initial) as { root?: { children?: unknown[] } }).root;
    return root?.children?.length ? initial : null;
  } catch {
    return null;
  }
}

/** Le retour à la ligne, nommé pour ne pas l'écrire en littéral partout. */
const NL = "\n";

/** What the field can be asked to do from outside. */
export interface ComposerHandle {
  /** Name an attachment — or anything else that is a file — at the caret. */
  insertRef: (path: string, label?: string) => void;
  /** Dictation, and anything else that writes for you. */
  insertText: (text: string) => void;
  /** Replaces everything — choosing a command from the list. */
  setText: (text: string) => void;
  /** Replaces everything with a document: text **and** the files it names. */
  setDoc: (parts: Part[]) => void;
  /** A folded wall of text, at the caret. */
  insertBlob: (path: string, body: string) => void;
  clear: () => void;
  focus: () => void;
  /** The message as it would go out, and the files it already names. */
  read: () => { text: string; used: string[] };
  /**
   * The document as **nodes**: text, and the things it points at.
   *
   * `read` flattens everything to the string the agent receives — that is its
   * job, and a label has no place in it. Saving a note is the opposite need:
   * the shape has to survive, or reopening rebuilds a name from a filename and
   * the title you chose is gone.
   */
  readDoc: () => Part[];
  /**
   * Où est le curseur, à l'écran, et ce qu'il y a juste avant lui.
   *
   * Pour poser un menu au bon endroit et décider s'il a lieu d'être. La
   * position vient de la sélection du navigateur et non du nœud Lexical : un
   * paragraphe fait toute la largeur, le curseur non, et un menu aligné sur le
   * bloc s'ouvrirait à gauche pendant qu'on écrit à droite.
   */
  caret: () => { x: number; y: number; before: string } | null;
  /** Retire les `n` caractères qui précèdent le curseur. */
  dropTyped: (n: number) => void;
}

/**
 * The document, walked node by node — keeping its shape.
 *
 * The twin of `drain`, and deliberately beside it: one flattens to the string
 * the agent receives, the other keeps what a string cannot carry. Two callers,
 * two needs, and the day the walk changes both are on the same screen.
 *
 * Consecutive text is joined rather than emitted piece by piece: what comes out
 * of here is written to a file, and a hundred fragments would make it a hundred
 * lines of nothing.
 */
function harvest(root: RootNode): Part[] {
  const out: Part[] = [];
  const text = (s: string) => {
    const last = out[out.length - 1];
    if (typeof last === "string") out[out.length - 1] = last + s;
    else out.push(s);
  };

  const walk = (node: LexicalNode, top: boolean) => {
    if ($isRefNode(node)) {
      const label = node.getLabel();
      out.push(label ? { path: node.getPath(), label } : { path: node.getPath() });
      return;
    }
    if ($isBlobNode(node)) return void text(node.getPath());
    if ($isTextNode(node)) {
      // Le gras rompt la coulée de texte : c'est une part à lui, et c'est ce
      // qui permet à `formatDoc` de décider comment l'écrire sans jamais
      // relire ce qu'il vient d'écrire.
      if (node.hasFormat("bold")) return void out.push({ bold: node.getTextContent() });
      return void text(node.getTextContent());
    }
    if ($isLineBreakNode(node)) return void text(NL);
    if ($isDecoratorNode(node)) return;
    if ($isElementNode(node)) {
      node.getChildren().forEach((k) => walk(k, false));
      if (top) text(NL);
    }
  };

  root.getChildren().forEach((n) => walk(n, true));
  // Le dernier retour est celui que l'éditeur pose derrière son dernier
  // paragraphe, pas une ligne vide que quelqu'un a voulue. Sans ça une note
  // gagne une ligne à chaque enregistrement.
  const last = out[out.length - 1];
  if (typeof last === "string" && last.endsWith(NL)) {
    out[out.length - 1] = last.slice(0, -1);
    if (out[out.length - 1] === "") out.pop();
  }
  return out;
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
    if ($isTextNode(node)) {
      // L'agent lit du markdown : `**…**` est la seule façon fidèle de lui dire
      // ce qu'on a mis en gras. Même règle d'écriture que pour le fichier — une
      // seule fonction, sinon le champ et la note diraient la même chose de
      // deux façons.
      const body = node.getTextContent();
      return void out.push(node.hasFormat("bold") ? boldly(body) : body);
    }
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
  onDraft,
  onLink,
  blobAt,
}: {
  handle: Ref<ComposerHandle>;
  onText: (text: string) => void;
  /** Absent where there is nobody to send to: Enter then does what Enter does. */
  onSend?: () => void;
  /** A key the surrounding screen wants first — the command list. True eats it. */
  onKey: (e: KeyboardEvent) => boolean;
  /** Files pasted. Writes them, and returns where they landed. */
  onFiles: (files: File[]) => Promise<string[]>;
  /** A paste too big for the field. Returns the path it was filed under. */
  onBlob: (body: string) => Promise<string>;
  /** The state, on the way out: the draft has to survive the tab going away. */
  onLeave: (state: string) => void;
  /**
   * Le même état, **pendant qu'on écrit**, une seconde après la dernière touche.
   *
   * Absent là où un brouillon perdu ne coûte rien. Présent, il est ce qui fait
   * survivre un message à la fermeture de l'application — `onLeave` ne se
   * déclenche qu'au démontage, et fermer une fenêtre n'en est pas un.
   */
  onDraft?: (state: string) => void;
  /**
   * Une adresse, ouverte depuis le texte. Absent : rien n'est cliquable.
   *
   * L'appelant décide **où** ça s'ouvre — c'est un réglage de projet, et
   * l'éditeur n'a pas à le connaître. Lui sait seulement qu'on a désigné un
   * lien.
   */
  onLink?: (url: string) => void;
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
  const cb = useRef({ onText, onSend, onKey, onFiles, onBlob, onLink, blobAt });
  cb.current = { onText, onSend, onKey, onFiles, onBlob, onLink, blobAt };

  /**
   * Le prochain collage passe **tel quel**, sans être classé en fichier.
   *
   * Un `paste` ne dit pas quelles touches l'ont provoqué : l'événement du
   * presse-papiers ne porte aucun modificateur. On note donc au clavier, une
   * frappe avant, que celui qui vient doit être laissé tranquille.
   *
   * Remis à zéro à **chaque** touche, puis réarmé si c'est la bonne : sans ça
   * un Ctrl+Maj+V qui n'aboutit à rien — la fenêtre perd le focus, on change
   * d'avis — laisserait le drapeau levé, et le Ctrl+V d'après collerait à plat
   * sans qu'on l'ait demandé. Un état qui survit à son geste est un piège.
   */
  const plainNext = useRef(false);

  /**
   * Ctrl+clic ouvre une adresse écrite dans le texte.
   *
   * **Avec le modificateur, jamais sans.** Dans un éditeur, un clic pose le
   * curseur : c'est le geste de loin le plus fréquent, et le détourner parce
   * qu'on a cliqué sur un mot qui ressemble à une URL rendrait le champ
   * imprévisible — on ne pourrait plus corriger une adresse mal tapée. Le
   * modificateur est la convention de tous les éditeurs de code, et c'est là
   * qu'on la prend.
   *
   * On lit le nœud sous le curseur plutôt que d'analyser le document : la seule
   * question est « qu'y a-t-il **là** », et le navigateur y répond exactement.
   */
  useEffect(() => {
    const root = editor.getRootElement();
    if (!root) return;
    const click = (e: MouseEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      const open = cb.current.onLink;
      if (!open) return;
      const pos = document.caretPositionFromPoint?.(e.clientX, e.clientY);
      const node = pos?.offsetNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return;
      const text = node.textContent ?? "";
      for (const m of text.matchAll(LINK)) {
        if (pos.offset >= m.index && pos.offset <= m.index + m[0].length) {
          e.preventDefault();
          e.stopPropagation();
          open(m[0]);
          return;
        }
      }
    };
    root.addEventListener("click", click, true);
    return () => root.removeEventListener("click", click, true);
  }, [editor]);

  useImperativeHandle(handle, () => ({
    insertRef: (path, label) =>
      editor.update(() => {
        $insertNodes([$createRefNode(path, label), $createTextNode(" ")]);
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
    /**
     * A whole document, reopened.
     *
     * `setText` couldn't do it: it makes a single text node, and a newline
     * inside one is a character Lexical never turns into a line break — a
     * forty-line note came back as one endless paragraph.
     *
     * So the line breaks become paragraphs, which is what they are, and the
     * files become the nodes they were. Nothing is selected at the end: this
     * runs on opening, and moving the caret would scroll a note you hadn't
     * started reading.
     */
    setDoc: (parts) =>
      editor.update(() => {
        const root = $getRoot().clear();
        let line = $createParagraphNode();
        root.append(line);
        for (const part of parts) {
          if (typeof part !== "string") {
            if ("bold" in part) {
              line.append($createTextNode(part.bold).toggleFormat("bold"));
              continue;
            }
            line.append($createRefNode(part.path, part.label));
            continue;
          }
          const [first, ...rest] = part.split("\n");
          if (first) line.append($createTextNode(first));
          for (const next of rest) {
            line = $createParagraphNode();
            root.append(line);
            if (next) line.append($createTextNode(next));
          }
        }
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
    readDoc: () => editor.getEditorState().read(() => harvest($getRoot())),
    caret: () => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return null;
      const range = sel.getRangeAt(0);
      // Un curseur sans épaisseur donne un rectangle plat mais placé ; les
      // rectangles de client sont vides en début de ligne, d'où le repli sur
      // celui du conteneur.
      const r = range.getBoundingClientRect();
      const node = range.startContainer;
      const before =
        node.nodeType === Node.TEXT_NODE
          ? (node.textContent ?? "").slice(0, range.startOffset).slice(-1)
          : "";
      return { x: r.left || r.x, y: r.bottom || r.y, before };
    },
    dropTyped: (n) =>
      editor.update(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel)) return;
        for (let i = 0; i < n; i++) sel.deleteCharacter(true);
      }),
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
   * Le brouillon, **mis de côté pendant qu'on écrit**.
   *
   * `onLeave` juste en dessous ne se déclenche qu'au démontage, et c'était
   * assez tant qu'on ne craignait que le changement d'onglet. Ça ne l'est plus :
   * fermer l'application sur le champ qu'on regardait ne démonte rien du tout,
   * et mangeait ce qu'on venait d'écrire.
   *
   * **Le document entier, pas son texte.** Un message qui nomme une image porte
   * un nœud, pas un chemin ; rendu en texte brut il revenait sous son écriture
   * et la vignette avait disparu. C'est le même état sérialisé que `onLeave`,
   * simplement plus souvent — il n'y a pas de structure à inventer, celle-ci
   * transporte déjà les refs et les pavés.
   *
   * **Temporisé**, et c'est là toute la raison pour laquelle `onLeave` ne le
   * faisait pas : sérialiser à chaque touche referait le travail sur un mur de
   * texte collé à chaque lettre tapée à côté. Une seconde d'inactivité suffit —
   * on perd au pire la dernière seconde de frappe, contre tout le message
   * jusqu'ici.
   */
  const draft = useRef(onDraft);
  draft.current = onDraft;
  useEffect(() => {
    if (!draft.current) return;
    let timer = 0;
    const stop = editor.registerUpdateListener(
      ({ editorState }: { editorState: EditorState }) => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          // Même règle qu'à la sortie : un document vide ne se met pas de côté,
          // Lexical refusant de restaurer une racine sans enfant.
          draft.current?.(
            editorState.isEmpty() ? "" : JSON.stringify(editorState.toJSON())
          );
        }, 1000);
      }
    );
    return () => {
      window.clearTimeout(timer);
      stop();
    };
  }, [editor]);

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
      /**
       * **Un document vide ne se met pas de côté.**
       *
       * Lexical refuse de restaurer un état dont la racine n'a aucun enfant —
       * `setEditorState` lève « the editor state is empty ». Or c'est
       * exactement ce qu'on lui rendait : un champ auquel on n'avait pas touché
       * était sérialisé tel quel, puis repassé en `editorState` au remontage,
       * et l'écran entier tombait sur sa pile d'erreurs.
       *
       * Il fallait déplacer un onglet entre deux cadres pour le déclencher —
       * ça change l'onglet actif des deux côtés, donc ça remonte un champ qui
       * avait été rangé vide. Rien à voir avec le glisser : celui-ci ne faisait
       * que révéler une bombe posée au rangement précédent.
       *
       * On rend une chaîne vide, que le montage lit comme « rien à restaurer ».
       */
      const state = editor.getEditorState();
      leave.current(state.isEmpty() ? "" : JSON.stringify(state.toJSON()));
    };
  }, [editor]);

  useEffect(
    () =>
      editor.registerCommand(
        KEY_DOWN_COMMAND,
        (e: KeyboardEvent) => {
          // Ctrl+Maj+V : le collage qui suit ne sera pas classé. On n'empêche
          // rien — c'est le navigateur qui colle, on se contente de savoir
          // comment on le lui a demandé.
          plainNext.current =
            (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "v";

          // **Never while composing.** On a French keyboard, `^` then `e` goes
          // through a composition, and Enter validates the accent. Sending
          // there would post the message in the middle of a word.
          if (editor.isComposing()) return false;
          if (cb.current.onKey(e)) {
            e.preventDefault();
            return true;
          }
          /**
           * Entrée envoie — **là où il y a quelque chose à envoyer**.
           *
           * Dans une note il n'y a personne au bout : la touche doit faire ce
           * qu'elle fait dans tout éditeur, aller à la ligne. Sans `onSend`
           * elle était interceptée puis jetée, et taper Entrée ne produisait
           * rien du tout — la pire des trois réponses possibles.
           *
           * `false` rend la touche à Lexical plutôt que d'insérer un saut à la
           * main : c'est lui qui sait ce qu'un retour signifie à cet endroit du
           * document, et une insertion maison casserait l'annulation.
           */
          if (e.key === "Enter" && !e.shiftKey) {
            if (!cb.current.onSend) return false;
            e.preventDefault();
            cb.current.onSend();
            return true;
          }
          /**
           * Ctrl+B met en gras.
           *
           * À la main, parce que l'éditeur est en texte brut : `RichTextPlugin`
           * apporterait la commande, mais aussi les titres, les listes et le
           * collage enrichi — tout un format pour une touche. La marque de gras
           * existe déjà sur les nœuds de texte, elle n'attendait que qu'on
           * l'actionne.
           *
           * Sur une sélection vide, ça n'échoue pas : Lexical retient le format
           * pour ce qui va être tapé, exactement comme partout ailleurs.
           */
          if (
            (e.ctrlKey || e.metaKey) &&
            !e.altKey &&
            !e.shiftKey &&
            e.key.toLowerCase() === "b"
          ) {
            e.preventDefault();
            editor.update(() => {
              const sel = $getSelection();
              if ($isRangeSelection(sel)) sel.formatText("bold");
            });
            return true;
          }
          /**
           * Couper une ligne, en déplacer une, les indenter : voir `lines`.
           *
           * **En dernier**, après tout ce qui peut avoir une raison de vouloir
           * la touche avant — la liste de commandes, le menu de références,
           * l'envoi. Ces raccourcis-là ne réclament rien à personne : ils
           * occupent des combinaisons qui, ici, ne faisaient rien. Tab est la
           * seule à être disputée, et l'ordre tranche tout seul : dans le champ
           * des conversations elle complète une commande slash, et cette
           * complétion passe par `onKey` bien avant d'arriver ici.
           */
          if (lineKeys(editor, e)) {
            e.preventDefault();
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

          /**
           * **Une image de chez nous se recolle par sa référence.**
           *
           * Le presse-papier porte les deux formes quand la copie vient d'une
           * vignette de l'atelier (voir `Shot`) : les pixels pour l'extérieur,
           * le chemin pour ici. Prendre les pixels écrirait un second fichier
           * dans `attachments/` — un doublon, et réduit à deux mille pixels
           * par le ré-encodage. Le même fichier doit servir.
           *
           * Ce qui distingue notre copie de toutes les autres, c'est **la
           * conjonction** : une image *et* un chemin nu à côté. Un chemin collé
           * seul reste du texte, comme avant. Une image copiée d'un navigateur
           * porte bien un `text/plain`, mais c'est une adresse — d'où le refus
           * de ce qui contient un `://`.
           */
          const beside = data.getData("text/plain").trim();
          const isRef =
            files.length > 0 &&
            !!beside &&
            !/\s/.test(beside) &&
            !beside.includes("://") &&
            /\.[A-Za-z0-9]{1,5}$/.test(beside);
          if (isRef) {
            editor.update(() => {
              $insertNodes([$createRefNode(beside), $createTextNode(" ")]);
            });
            return true;
          }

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

          // Consommé, quoi qu'il arrive : il vaut pour ce collage-ci et pour
          // aucun autre.
          const plain = plainNext.current;
          plainNext.current = false;

          // Below the threshold nothing changes: a paste that read well in the
          // field must keep landing in the field.
          //
          // Et **Ctrl+Maj+V passe outre**. Le classement en fichier est une
          // supposition — mille lignes noient une demande — mais c'est une
          // supposition, et elle a tort une fois sur dix : un long extrait
          // qu'on veut vraiment dans la phrase, un fichier de configuration à
          // commenter ligne à ligne. Le raccourci qui veut dire « colle sans y
          // toucher » partout ailleurs veut dire la même chose ici.
          const { lines, chars } = cb.current.blobAt;
          if (plain || (body.split(NL).length <= lines && body.length <= chars)) {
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
  onDraft,
  onLink,
  blobAt,
}: {
  handle: Ref<ComposerHandle>;
  /** A serialised state to reopen, when coming back to a tab. */
  initial: string | null;
  /** Absent là où la page blanche se passe d'explication — une note. */
  placeholder?: string;
  disabled?: boolean;
  onText: (text: string) => void;
  onSend?: () => void;
  onKey: (e: KeyboardEvent) => boolean;
  onFiles: (files: File[]) => Promise<string[]>;
  onBlob: (body: string) => Promise<string>;
  onLeave: (state: string) => void;
  onDraft?: (state: string) => void;
  onLink?: (url: string) => void;
  blobAt: { lines: number; chars: number };
}) {
  return (
    <LexicalComposer
      initialConfig={{
        namespace: "composer",
        nodes: [RefNode, BlobNode],
        editable: !disabled,
        // `null` plutôt qu'une chaîne vide, et **jamais** un document sans
        // contenu : voir `usable`. Un brouillon qu'on ne peut pas rouvrir vaut
        // moins qu'un champ vierge, et il ne doit surtout pas coûter l'écran.
        editorState: usable(initial),
        // Rien ne se met en forme ici, et les paragraphes sont réglés par une
        // règle sur la racine (`.input p`) plutôt que par ce thème : elle ne
        // peut pas les manquer, et il n'y a qu'un endroit à corriger.
        theme: {},
        // A broken editor must not take the window with it. It says so in the
        // console and the field goes on: losing a draft is bad, losing the
        // whole screen is worse.
        onError: (e: Error) => console.error(e),
      }}
    >
      <PlainTextPlugin
        contentEditable={
          /* **Absent, pas vide.** Sans texte à proposer il ne faut pas de
             boîte du tout : une boîte vide reste dans le flux, et Lexical
             signale un `aria-placeholder` qui n'annonce rien. */
          placeholder ? (
            <ContentEditable
              {...cn("input")}
              aria-placeholder={placeholder}
              placeholder={<div {...cn("placeholder")}>{placeholder}</div>}
            />
          ) : (
            <ContentEditable {...cn("input")} />
          )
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
        onDraft={onDraft}
        onLink={onLink}
        blobAt={blobAt}
      />
    </LexicalComposer>
  );
}

export type { LexicalEditor };
