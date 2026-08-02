import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

export interface Bookmark {
  url: string;
  title: string;
}

/**
 * The project's bookmarks, shared by the preview window.
 *
 * They are read in two places that can't see each other: the tab row, in the
 * title bar, and the home screen, in the frame. Two copies of the state would
 * have ended up contradicting each other — a tab carrying a name the grid
 * doesn't know. One list, one name per address.
 */
let list: Bookmark[] = [];
const listeners = new Set<() => void>();

function set(next: Bookmark[]) {
  list = next;
  listeners.forEach((l) => l());
}

/**
 * The anchor points at a place in a page, not at a page.
 *
 * The same rule as in Rust, and it has to stay that way: it's what decides
 * whether the star is filled and whether the tab carries your name.
 */
const cut = (u: string) => u.split("#")[0].replace(/\/$/, "");

/** Two addresses point at the same bookmark if everything but the anchor matches. */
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
    // The screen first: naming can't be refused.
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

  /** The name given to this address, if there is one. */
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
