import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkKeepUnderscores from "./underscores";

/**
 * Ce que l'agent écrit, rendu comme sur le PC (`src/components/Markdown.tsx`) :
 * titres, listes, code, tableaux.
 *
 * Un lien part dans un nouvel onglet : l'appli installée n'a pas de bouton
 * retour, et une page ouverte à sa place la remplacerait.
 */
export default function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkKeepUnderscores]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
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
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
