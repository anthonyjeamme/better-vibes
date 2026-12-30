import { useEffect } from "react";
import { CopyPlus, Link, LoaderCircle, Plus, Star, StarOff } from "lucide-react";
import type { ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import { bookmarks, sameUrl, useBookmarks } from "../store/bookmarks";
import { previewTabs, usePreviewTabs } from "../store/previewTabs";
import { useIdentities } from "../store/identities";
import IdentityMark from "./IdentityMark";
import TabStrip from "./TabStrip";
import styles from "./PreviewTabs.module.scss";

const cn = getClassName(styles);

/**
 * What you read on a tab — from the most specific to the most general.
 *
 *   1. **this tab's name**, if it has one. Two tabs can hold the same page to
 *      try two things; it's the only level able to tell them apart, so it's the
 *      one that wins;
 *   2. **the bookmark's name**, which holds for the address, in every tab and
 *      on the days that follow;
 *   3. the `<title>` the page claims;
 *   4. its address, failing anything better.
 *
 * Each level speaks of something narrower than the next. That's what makes the
 * order obvious rather than arbitrary.
 */
function label(url: string, title: string, tab: string, mark: string) {
  if (tab.trim()) return tab.trim();
  if (mark.trim()) return mark.trim();
  if (title.trim()) return title.trim();
  if (!url) return translate("app.newTab");
  try {
    const u = new URL(url);
    return u.pathname === "/" ? u.host : u.pathname;
  } catch {
    return url;
  }
}

/**
 * The browser's tabs, in the title bar.
 *
 * Put there rather than above the page: it's the place Chrome invented and it
 * is the right one — the title bar is lost to the content anyway. The behaviour
 * comes from `TabStrip`, like the conversations': you only learn a gesture
 * once.
 */
export default function PreviewTabs({ projectId }: { projectId: string }) {
  const t = useT();
  const { tabs, active } = usePreviewTabs();
  const marks = useBookmarks();
  const { list: who } = useIdentities(projectId);

  // This row lives in a different webview from the preview: it loads the list
  // for itself, or it would know no names at startup.
  useEffect(() => {
    void bookmarks.load(projectId);
  }, [projectId]);

  if (tabs.length === 0) return null;

  // A fresh tab opens on the project's bookmarks.
  //
  // It used to copy the current origin, which gave the page you already had in
  // front of you: one more tab for nothing. The project's addresses are what
  // you actually want at that moment, and they're written in the repo — so the
  // same for whoever opens it.
  // It stays in the identity you are in, like Ctrl+T.
  const open = () => void previewTabs.open("", projectId, tabs[active]?.identity);

  /** Whose tab it is. With a single identity there is nothing to tell apart. */
  const markOf = (id: string) => {
    const one = who.length > 1 ? who.find((i) => i.id === id) : undefined;
    return one && <IdentityMark identity={one} />;
  };

  /**
   * What the generic row can't know: what you do with a page.
   *
   * A fresh tab has no address — so nothing to duplicate, file or copy. It only
   * gets what the row knows how to do for everyone.
   */
  const menuOf = (id: string): ContextMenuItem[] => {
    const t = tabs.find((x) => x.id === id);
    if (!t?.url) return [];
    const kept = marks.some((b) => sameUrl(b.url, t.url));

    return [
      {
        // Two tabs on the same page to try two things: it's the gesture that
        // opens the second, and the renaming that tells them apart.
        label: translate("preview.duplicateTab"),
        icon: <CopyPlus size={12} strokeWidth={1.75} />,
        onSelect: () => void previewTabs.open(t.url, projectId, t.identity),
      },
      {
        label: translate(kept ? "preview.removeBookmark" : "preview.addBookmark"),
        icon: kept ? (
          <StarOff size={12} strokeWidth={1.75} />
        ) : (
          <Star size={12} strokeWidth={1.75} />
        ),
        // The bar's star only applies to the tab on screen; here you file any
        // one of them without having to go there first.
        onSelect: () =>
          kept
            ? bookmarks.remove(projectId, t.url)
            : void bookmarks.add(projectId, t.url, t.title),
      },
      {
        label: translate("preview.copyAddress"),
        icon: <Link size={12} strokeWidth={1.75} />,
        onSelect: () => void navigator.clipboard.writeText(t.url).catch(() => {}),
      },
    ];
  };

  return (
    <TabStrip
      className={styles.strip}
      items={tabs.map((t) => ({
        id: t.id,
        label: label(
          t.url,
          t.title,
          t.name,
          marks.find((b) => sameUrl(b.url, t.url))?.title ?? ""
        ),
        title: t.url,
        lead: (t.loading || markOf(t.identity)) && (
          <span {...cn("lead")}>
            {t.loading && <LoaderCircle {...cn("spin")} size={11} strokeWidth={2} />}
            {markOf(t.identity)}
          </span>
        ),
      }))}
      active={tabs[active]?.id ?? ""}
      onSelect={(id) => void previewTabs.select(id)}
      onClose={(id) => void previewTabs.close(id)}
      onReorder={(id, to) => void previewTabs.move(id, to)}
      // Renaming here names **this tab**, and nothing else. Two tabs on the same
      // page for two different trials must be able to carry two names — a name
      // filed under the address would give them the same one. The place's name
      // is given on the home screen: the other gesture, the other object.
      onRename={(id, name) => void previewTabs.rename(id, name)}
      menuOf={menuOf}
      onCreate={open}
    >
      <button {...cn("add")} aria-label={t("app.newTab")} onClick={open}>
        <Plus size={12} strokeWidth={2} />
      </button>
    </TabStrip>
  );
}
