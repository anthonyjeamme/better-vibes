import { useEffect, useRef, useState } from "react";
import { Pencil, Star, Trash2 } from "lucide-react";
import ContextMenu from "./ContextMenu";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import type { Bookmark } from "../store/bookmarks";
import styles from "./PreviewHome.module.scss";

const cn = getClassName(styles);

/** The address as recognised at a glance: the host, then the path. */
function shown(url: string) {
  try {
    const u = new URL(url);
    return { host: u.host, path: u.pathname === "/" ? "" : u.pathname };
  } catch {
    return { host: url, path: "" };
  }
}

/**
 * A fresh tab's home screen: the project's addresses.
 *
 * It occupies the hole reserved for pages — which is empty, since a home tab
 * has no webview. Nothing is laid over it, so what we draw here is visible;
 * it's the only place in this window where that's true.
 *
 * These aren't browser bookmarks: they're in the repo, so they belong to the
 * project and not to the machine. Whoever opens it finds the staging and the
 * admin without having to ask.
 *
 * This is also where you **name a place**, durably — as distinct from the name
 * you give a tab, which is only for that tab and doesn't outlive it.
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
  const t = useT();
  /** The address being edited. One at a time: you name, you don't fill in a
   *  form. */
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
          {t("preview.bookmarks")}
        </div>

        {bookmarks.length === 0 ? (
          <p {...cn("empty")}>{t("preview.noBookmarks")}</p>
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
                    // The same gesture as in the tab row, on the object next
                    // door: you only learn to rename once.
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setDraft(b.title);
                      setEditing(b.url);
                    }}
                  >
                    {/* An initial rather than a favicon: fetching one would mean
                        going to the network for a page we haven't opened yet. */}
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
