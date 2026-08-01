import { Star, Trash2 } from "lucide-react";
import ContextMenu from "./ContextMenu";
import getClassName from "../lib/classname";
import styles from "./PreviewHome.module.scss";

const cn = getClassName(styles);

export interface Bookmark {
  url: string;
  title: string;
}

/** L'adresse telle qu'on la reconnaît d'un coup d'œil : l'hôte, puis le chemin. */
function shown(url: string) {
  try {
    const u = new URL(url);
    return { host: u.host, path: u.pathname === "/" ? "" : u.pathname };
  } catch {
    return { host: url, path: "" };
  }
}

/**
 * L'accueil d'un onglet neuf : les adresses du projet.
 *
 * Il occupe le trou réservé aux pages — qui est vide, puisqu'un onglet
 * d'accueil n'a pas de webview. Rien n'est posé par-dessus, donc ce qu'on
 * dessine ici se voit ; c'est le seul endroit de cette fenêtre où c'est vrai.
 *
 * Ce ne sont pas des marque-pages de navigateur : ils sont dans le repo, donc
 * ils appartiennent au projet et non à la machine. Celui qui l'ouvre trouve le
 * staging et l'admin sans avoir à les demander.
 */
export default function PreviewHome({
  bookmarks,
  onOpen,
  onRemove,
}: {
  bookmarks: Bookmark[];
  onOpen: (url: string) => void;
  onRemove: (url: string) => void;
}) {
  return (
    <div {...cn("PreviewHome")}>
      <div {...cn("inner")}>
        <div {...cn("head")}>
          <Star size={12} strokeWidth={1.75} />
          Project bookmarks
        </div>

        {bookmarks.length === 0 ? (
          <p {...cn("empty")}>
            Nothing here yet. Open a page and click the star in the address bar
            — bookmarks live in the project, so everyone who opens it gets them.
          </p>
        ) : (
          <div {...cn("grid")}>
            {bookmarks.map((b) => {
              const s = shown(b.url);
              return (
                <ContextMenu
                  key={b.url}
                  options={[
                    {
                      label: "Remove",
                      icon: <Trash2 size={12} strokeWidth={1.75} />,
                      danger: true,
                      onSelect: () => onRemove(b.url),
                    },
                  ]}
                >
                  <button
                    {...cn("card")}
                    title={b.url}
                    onClick={() => onOpen(b.url)}
                  >
                    {/* Une initiale plutôt qu'une favicon : la chercher
                        demanderait d'aller sur le réseau pour une page qu'on
                        n'a pas encore ouverte. */}
                    <span {...cn("mark")}>
                      {(b.title || s.host).charAt(0).toUpperCase()}
                    </span>
                    <span {...cn("who")}>
                      <span {...cn("name")}>{b.title || s.host}</span>
                      <span {...cn("addr")}>
                        {s.host}
                        {s.path}
                      </span>
                    </span>
                  </button>
                </ContextMenu>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
