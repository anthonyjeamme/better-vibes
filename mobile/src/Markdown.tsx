import { isValidElement, useMemo } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkKeepUnderscores from "./underscores";
import EmbedView from "./EmbedView";

/** `C:/a.png` n'est pas un protocole : sans ça, l'adresse serait effacée. */
const keepDrive = (url: string) => (/^[A-Za-z]:[\\/]/.test(url) ? url : defaultUrlTransform(url));

const samePath = (s: string) => {
  let p = s;
  try {
    p = decodeURIComponent(s);
  } catch {
    /* un `%` du nom, pas un encodage */
  }
  return p.replace(/\\/g, "/").replace(/^file:\/\/\/?/i, "").replace(/^\.\//, "");
};

/**
 * Un lien vers un fichier du PC ne mène nulle part ici. Si c'est une image, sa
 * vignette est sous le message (`Shots`) : le lien l'ouvre en grand.
 */
function openShot(e: React.MouseEvent<HTMLElement>, href: string) {
  e.preventDefault();
  const all = e.currentTarget.closest(".msg")?.querySelectorAll<HTMLElement>("[data-shot-path]");
  [...(all ?? [])].find((n) => samePath(n.dataset.shotPath!) === samePath(href))?.click();
}

/**
 * Ce que l'agent écrit, rendu comme sur le PC (`src/components/Markdown.tsx`) :
 * titres, listes, code, tableaux.
 *
 * Un lien part dans un nouvel onglet : l'appli installée n'a pas de bouton
 * retour, et une page ouverte à sa place la remplacerait.
 *
 * `project` : ce qu'un agent de ce projet écrit, donc ses pages vivantes aussi
 * (`EmbedView`). Sans lui, le bloc reste du code.
 */
export default function Markdown({ children, project }: { children: string; project?: string }) {
  // La même table à chaque rendu : sinon React remonte tout le message, et une
  // page posée dedans se recharge.
  const components = useMemo<Components>(
    () => ({
          pre: ({ children: code }) => {
            const p = isValidElement(code)
              ? (code.props as { className?: string; children?: unknown })
              : null;
            const lang = /(^|\s)language-(embed|tester)(\s|$)/.exec(p?.className ?? "")?.[2];
            return project && lang ? (
              <EmbedView source={String(p!.children)} project={project} button={lang === "tester"} />
            ) : (
              <pre>{code}</pre>
            );
          },
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                if (href && !/^(?:(?!file:)[a-z][a-z0-9+.-]+:|\/\/|#)/i.test(href)) openShot(e, href);
              }}
            >
              {children}
            </a>
          ),
          // Une image du projet n'a pas d'adresse ici : le poste en envoie une
          // copie, montrée sous le message (`Shots.tsx`). Seule une adresse web
          // s'affiche sur place.
          img: ({ src, alt }) =>
            typeof src === "string" && /^https?:/i.test(src) ? <img src={src} alt={alt} /> : null,
          // Un tableau plus large que l'écran défile seul, sans pousser la page.
          table: ({ children }) => (
            <div className="table-wrap">
              <table>{children}</table>
            </div>
          ),
    }),
    [project]
  );
  return (
    <div className="markdown">
      <ReactMarkdown urlTransform={keepDrive} remarkPlugins={[remarkGfm, remarkKeepUnderscores]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
