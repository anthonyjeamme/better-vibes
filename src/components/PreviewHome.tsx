import { useEffect, useRef, useState } from "react";
import { Pencil, Star, Trash2 } from "lucide-react";
import ContextMenu from "./ContextMenu";
import getClassName from "../lib/classname";
import type { Bookmark } from "../store/bookmarks";
import styles from "./PreviewHome.module.scss";

const cn = getClassName(styles);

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
 *
 * C'est aussi ici qu'on **nomme un lieu**, durablement — à distinguer du nom
 * qu'on donne à un onglet, qui ne vaut que pour lui et ne lui survit pas.
 */
export default function PreviewHome({
  bookmarks,
  onOpen,
  onRename,
  onRemove,
}: {
  bookmarks: Bookmark[];
  onOpen: (url: string) => void;
  onRename: (url: string, title: string) => void;
  onRemove: (url: string) => void;
}) {
  /** L'adresse en cours d'édition. Une à la fois : on nomme, on ne remplit pas
   *  un formulaire. */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) field.current?.select();
  }, [editing]);

  const commit = () => {
    if (editing === null) return;
    onRename(editing, draft);
    setEditing(null);
  };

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

              if (editing === b.url) {
                return (
                  <div key={b.url} {...cn("card", "editing")}>
                    <span {...cn("mark")}>
                      {(draft || s.host).charAt(0).toUpperCase()}
                    </span>
                    <input
                      {...cn("field")}
                      ref={field}
                      value={draft}
                      spellCheck={false}
                      placeholder={s.host}
                      onChange={(e) => setDraft(e.target.value)}
                      onBlur={commit}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commit();
                        if (e.key === "Escape") setEditing(null);
                      }}
                    />
                  </div>
                );
              }

              return (
                <ContextMenu
                  key={b.url}
                  options={[
                    {
                      label: "Rename",
                      icon: <Pencil size={12} strokeWidth={1.75} />,
                      onSelect: () => {
                        setDraft(b.title);
                        setEditing(b.url);
                      },
                    },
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
                    // Le même geste que dans la rangée d'onglets, sur l'objet
                    // d'à côté : on n'apprend à renommer qu'une fois.
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setDraft(b.title);
                      setEditing(b.url);
                    }}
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
