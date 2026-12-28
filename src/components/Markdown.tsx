import { isValidElement, memo, useMemo, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkKeepUnderscores from "../lib/underscores";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { codeKind } from "../lib/codekind";
import { looksLikePath } from "../lib/docpath";
import { openDoc } from "../store/openDoc";
import CopyButton from "./CopyButton";
import TaskChip, { TASK_ID } from "./TaskChip";
import Shot from "./Shot";
import Embed from "./Embed";
import TestButton from "./TestButton";
import { fixImageLinks, imagePaths, localImage, samePath } from "../lib/agentImages";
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
 * Le filtre d'adresses de `react-markdown`, sauf pour un chemin Windows.
 *
 * `C:/captures/a.png` commence comme un protocole — `c:` — inconnu, et le
 * filtre l'effaçait : l'image devenait une adresse vide. Une lettre de lecteur
 * seule n'est pas un schéma ; le reste passe toujours par le filtre.
 */
function keepDrive(url: string): string {
  return /^[A-Za-z]:[\\/]/.test(url) ? url : defaultUrlTransform(url);
}

/** Un bloc `tester` (un bouton) ou `embed` (la page sur place), et son contenu. */
function pageBlock(children: ReactNode): { lang: string; source: string } | null {
  if (!isValidElement(children)) return null;
  const { className } = children.props as { className?: string };
  const lang = /(^|\s)language-(embed|tester)(\s|$)/.exec(className ?? "")?.[2];
  return lang ? { lang, source: textOf(children) } : null;
}

/**
 * Markdown rendering of messages.
 * Links NEVER navigate inside the webview — they go to the system browser,
 * or the application disappears under the page it opened.
 */
function MarkdownBase({
  children,
  projectId,
  images = false,
}: {
  children: string;
  /** Without it a task identifier stays an identifier: a chip has to be able
   *  to look the task up, and tasks are per project. */
  projectId?: string;
  /**
   * Montrer, sous le texte, les images qu'il nomme — voir `lib/agentImages`.
   *
   * Pour ce qu'un agent écrit, pas pour un document : un `.md` du dépôt cite
   * ses images relativement à **son** dossier, et une galerie sous une note
   * serait du bruit qu'on n'a pas demandé.
   *
   * Et ses pages vivantes (`Embed`), pour la même raison : un document ou le
   * message de quelqu'un d'autre n'a pas à en charger une ici.
   */
  images?: boolean;
}) {
  const text = useMemo(() => (images ? fixImageLinks(children) : children), [children, images]);
  const shots = images ? imagePaths(children, { inPlace: true }) : [];
  // **La même table d'un rendu à l'autre.** Une fonction neuve est, pour React,
  // un autre composant : tout le message était démonté puis remonté à chaque
  // mot reçu, et une page posée dedans se serait rechargée autant de fois.
  const components = useMemo<Components>(
    () => ({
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
          pre: ({ children }) => {
            const page = images && projectId ? pageBlock(children) : null;
            if (page) {
              const Page = page.lang === "tester" ? TestButton : Embed;
              return <Page source={page.source} projectId={projectId!} />;
            }
            return (
              <div {...cn("codeWrap")}>
                <pre>{children}</pre>
                <CopyButton
                  text={textOf(children)}
                  className={cn("codeCopy").className}
                  title={translate("common.copyCode")}
                />
              </div>
            );
          },
          /* Une image Markdown qui pointe dans le projet : la vignette, là où
           * elle est écrite. Le `<img>` nu chargeait un chemin relatif depuis
           * l'adresse de l'appli — c'est-à-dire nulle part. Une adresse web,
           * elle, garde le rendu ordinaire. */
          img: ({ src, alt }) => {
            const url = typeof src === "string" ? src : "";
            if (!url || /^(https?:|data:|blob:)/i.test(url)) return <img src={url} alt={alt} />;
            let path = url;
            try {
              path = decodeURI(url);
            } catch {
              /* écrit tel quel : on le garde tel quel */
            }
            return <Shot path={path} projectId={projectId} />;
          },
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
                // Un lien vers une image du projet : sa vignette est dans ce
                // message (`shots`), et c'est elle qui sait s'ouvrir en grand.
                if (images && href && localImage(href)) {
                  const all = e.currentTarget
                    .closest("[data-markdown]")
                    ?.querySelectorAll<HTMLElement>("[data-shot]");
                  [...(all ?? [])].find((n) => samePath(n.dataset.shot!) === samePath(href))?.click();
                  return;
                }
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
    }),
    [projectId, images]
  );
  return (
    <div {...cn("Markdown")} data-markdown="">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkKeepUnderscores]}
        urlTransform={keepDrive}
        components={components}
      >
        {text}
      </ReactMarkdown>
      {shots.length > 0 && (
        <div {...cn("shots")}>
          {shots.map((p) => (
            <Shot key={p} path={p} projectId={projectId} />
          ))}
        </div>
      )}
    </div>
  );
}

export const Markdown = memo(MarkdownBase);
