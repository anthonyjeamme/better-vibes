import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

export interface Bookmark {
  url: string;
  title: string;
}

/**
 * Les favoris du projet, partagés par la fenêtre d'aperçu.
 *
 * Ils sont lus à deux endroits qui ne se voient pas : la rangée d'onglets, dans
 * la barre de titre, et l'accueil, dans le cadre. Deux copies d'état auraient
 * fini par se contredire — un onglet portant un nom que la grille ne connaît
 * pas. Une seule liste, un seul nom par adresse.
 */
let list: Bookmark[] = [];
const listeners = new Set<() => void>();

function set(next: Bookmark[]) {
  list = next;
  listeners.forEach((l) => l());
}

/**
 * L'ancre désigne un endroit dans une page, pas une page.
 *
 * La même règle qu'en Rust, et il faut qu'elle le reste : c'est elle qui décide
 * si l'étoile est pleine et si l'onglet porte ton nom.
 */
const cut = (u: string) => u.split("#")[0].replace(/\/$/, "");

/** Deux adresses désignent le même favori si tout compte sauf l'ancre. */
export const sameUrl = (a: string, b: string) => cut(a) === cut(b);

export const bookmarks = {
  load: (projectId: string) =>
    invoke<Bookmark[]>("bookmarks_list", { projectId })
      .then(set)
      .catch(() => {}),

  add: (projectId: string, url: string, title: string) =>
    invoke<Bookmark[]>("bookmark_add", { projectId, url, title })
      .then(set)
      .catch(() => {}),

  rename: (projectId: string, url: string, title: string) => {
    // L'écran d'abord : nommer ne peut pas être refusé.
    const clean = title.trim();
    set(
      list.some((b) => cut(b.url) === cut(url))
        ? list.map((b) => (cut(b.url) === cut(url) ? { ...b, title: clean } : b))
        : [{ url, title: clean }, ...list]
    );
    void invoke<Bookmark[]>("bookmark_rename", { projectId, url, title })
      .then(set)
      .catch(() => {});
  },

  remove: (projectId: string, url: string) => {
    set(list.filter((b) => cut(b.url) !== cut(url)));
    void invoke<Bookmark[]>("bookmark_remove", { projectId, url })
      .then(set)
      .catch(() => {});
  },

  /** Le nom qu'on a donné à cette adresse, s'il y en a un. */
  titleOf: (url: string) =>
    list.find((b) => cut(b.url) === cut(url))?.title ?? "",

  has: (url: string) => list.some((b) => cut(b.url) === cut(url)),

  get: () => list,
};

export function useBookmarks(): Bookmark[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => list
  );
}
