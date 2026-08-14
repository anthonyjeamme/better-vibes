import { isValidElement, memo, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { codeKind } from "../lib/codekind";
import { looksLikePath } from "../lib/docpath";
import { openDoc } from "../store/openDoc";
import CopyButton from "./CopyButton";
import TaskChip, { TASK_ID } from "./TaskChip";
import { translate } from "../i18n";
import styles from "./Markdown.module.scss";

const cn = getClassName(styles);

/**
 * Le texte d'un morceau d'arbre React.
 *
 * Récursif, parce qu'un bloc de code est un `<code>` dans un `<pre>`, et qu'il
 * contiendra un jour des `<span>` de coloration. Chercher la chaîne à une
 * profondeur fixe, c'est écrire une règle qui a raison une seule fois.
 */
function textOf(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
}

/**
 * Markdown rendering of messages.
 * Links NEVER navigate inside the webview — they go to the system browser,
 * or the application disappears under the page it opened.
 */
function MarkdownBase({
  children,
  projectId,
}: {
  children: string;
  /** Without it a task identifier stays an identifier: a chip has to be able
   *  to look the task up, and tasks are per project. */
  projectId?: string;
}) {
  return (
    <div {...cn("Markdown")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // A table can be wider than the column it lands in, and the only
          // honest answer is to let it scroll on its own rather than squeeze
          // five columns into three hundred pixels. That takes a box around
          // it — which is also what carries the frame, see the stylesheet.
          /* Un bloc de code, avec de quoi l'emporter.
           *
           * **Le texte est lu dans les nœuds, pas dans le DOM.** Un bloc coloré
           * ou enrichi n'est plus une chaîne à ce stade — c'est un arbre de
           * `<span>` — et `textContent` sur l'élément rendu marcherait
           * aujourd'hui pour casser le jour où l'on ajoute la coloration. On
           * descend donc dans les enfants React, ce qui est vrai dans les deux
           * cas.
           *
           * L'enveloppe existe pour porter le bouton : `pre` défile
           * horizontalement, et un bouton posé dedans partirait avec le texte
           * dès qu'on fait glisser une ligne longue. */
          pre: ({ children }) => (
            <div {...cn("codeWrap")}>
              <pre>{children}</pre>
              <CopyButton
                text={textOf(children)}
                className={cn("codeCopy").className}
                title={translate("common.copyCode")}
              />
            </div>
          ),
          table: ({ children }) => (
            <div {...cn("tableWrap")}>
              <table>{children}</table>
            </div>
          ),
          /* An identifier the agent wrote in backticks — `20260801161000` —
             is the one form we can recognise without guessing: fourteen digits
             and nothing else. A code block can't collide with it, so there's
             no need to tell inline from fenced.
             Anything that doesn't match falls through to ordinary code, which
             is the point: we'd rather show a number than name the wrong
             task. */
          /* Et un chemin de fichier, pour la même raison exactement.
           *
           * Un agent écrit « la spec est dans `docs/spec.md` » — et ce chemin
           * n'était qu'un mot. Le fichier avait été écrit sous nos yeux, ses
           * diffs défilaient au-dessus, et il fallait sortir de l'outil pour
           * lire ce que l'outil venait de produire.
           *
           * Les guillemets obliques sont le signal, comme pour l'identifiant :
           * c'est là que les agents mettent les chemins, et ça évite d'aller
           * fouiller la prose au risque de rendre cliquable un `et/ou`. La
           * reconnaissance est dans `lib/docpath`, étroite exprès. */
          /* Et une teinte selon ce que le morceau nomme — un fichier, un appel,
           * ou rien de reconnaissable. Voir `lib/codekind` pour ce qu'on
           * accepte de reconnaître. C'est du décor au sens strict : la couleur
           * ne promet rien, ne clique pas, et une erreur de classement ne coûte
           * qu'une nuance. La règle est ailleurs — ce qui s'ouvre, c'est
           * `looksLikePath`, et lui seul. */
          code: ({ children, ...rest }) => {
            const text = String(children);
            if (projectId && TASK_ID.test(text)) {
              return <TaskChip projectId={projectId} id={text} />;
            }
            const kind = codeKind(text);
            if (looksLikePath(text)) {
              return (
                <code
                  {...rest}
                  {...cn("path", kind).merge(rest.className)}
                  onClick={() => openDoc(text)}
                >
                  {children}
                </code>
              );
            }
            // Sans teinte, on rend le `code` tel quel : la classe de langue que
            // pose `react-markdown` sur un bloc clôturé est à lui, pas à nous.
            if (!kind) return <code {...rest}>{children}</code>;
            return (
              <code {...rest} {...cn(kind).merge(rest.className)}>
                {children}
              </code>
            );
          },
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                // Le `catch` n'est pas décoratif : un lien qui n'ouvre pas —
                // schéma inconnu, cible refusée — rejetait sans repreneur, et
                // le filet de démarrage peignait alors tout l'écran. Un lien
                // mort dans un message d'agent ne doit coûter qu'une ligne de
                // journal, et il y en a un par message rendu.
                if (href)
                  void invoke("open_external", { url: href }).catch((err) =>
                    console.error("open_external", href, err)
                  );
              }}
            >
              {children}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

export const Markdown = memo(MarkdownBase);
