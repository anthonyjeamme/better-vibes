import { useEffect } from "react";
import { CopyPlus, Link, Plus, Star, StarOff } from "lucide-react";
import type { ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import { bookmarks, sameUrl, useBookmarks } from "../store/bookmarks";
import { previewTabs, usePreviewTabs } from "../store/previewTabs";
import TabStrip from "./TabStrip";
import styles from "./PreviewTabs.module.scss";

const cn = getClassName(styles);

/**
 * Ce qu'on lit sur un onglet — du plus précis au plus général.
 *
 *   1. **le nom de cet onglet-ci**, s'il en a un. Deux onglets peuvent tenir la
 *      même page pour éprouver deux choses ; c'est le seul niveau capable de
 *      les distinguer, donc c'est lui qui gagne ;
 *   2. **le nom du favori**, qui vaut pour l'adresse, dans tous les onglets et
 *      les jours suivants ;
 *   3. le `<title>` que la page revendique ;
 *   4. son adresse, faute de mieux.
 *
 * Chaque niveau parle de quelque chose de plus étroit que le suivant. C'est ce
 * qui rend l'ordre évident plutôt qu'arbitraire.
 */
function label(url: string, title: string, tab: string, mark: string) {
  if (tab.trim()) return tab.trim();
  if (mark.trim()) return mark.trim();
  if (title.trim()) return title.trim();
  if (!url) return "New tab";
  try {
    const u = new URL(url);
    return u.pathname === "/" ? u.host : u.pathname;
  } catch {
    return url;
  }
}

/**
 * Les onglets du navigateur, dans la barre de titre.
 *
 * Posés là plutôt qu'au-dessus de la page : c'est la place que Chrome a
 * inventée et elle est juste — la barre de titre est de toute façon perdue pour
 * le contenu. Le comportement vient de `TabStrip`, comme celui des
 * conversations : on n'apprend un geste qu'une fois.
 */
export default function PreviewTabs({ projectId }: { projectId: string }) {
  const { tabs, active } = usePreviewTabs();
  const marks = useBookmarks();

  // Cette rangée vit dans une autre webview que l'aperçu : elle charge la liste
  // pour elle-même, sinon elle ne connaîtrait aucun nom au démarrage.
  useEffect(() => {
    void bookmarks.load(projectId);
  }, [projectId]);

  if (tabs.length === 0) return null;

  // Un onglet neuf s'ouvre sur les favoris du projet.
  //
  // Il recopiait l'origine courante, ce qui donnait la page qu'on avait déjà
  // sous les yeux : un onglet de plus pour rien. Les adresses du projet sont ce
  // qu'on veut réellement à ce moment-là, et elles sont écrites dans le repo —
  // donc les mêmes pour qui l'ouvre.
  const open = () => void previewTabs.open("", projectId);

  /**
   * Ce que la rangée générique ne peut pas savoir : ce qu'on fait d'une page.
   *
   * Un onglet neuf n'a pas d'adresse — donc rien à dupliquer, ranger ni
   * copier. Il ne reçoit que ce que la rangée sait faire pour tout le monde.
   */
  const menuOf = (id: string): ContextMenuItem[] => {
    const t = tabs.find((x) => x.id === id);
    if (!t?.url) return [];
    const kept = marks.some((b) => sameUrl(b.url, t.url));

    return [
      {
        // Deux onglets sur la même page pour éprouver deux choses : c'est le
        // geste qui ouvre le second, et le renommage qui les distingue.
        label: "Duplicate",
        icon: <CopyPlus size={12} strokeWidth={1.75} />,
        onSelect: () => void previewTabs.open(t.url, projectId),
      },
      {
        label: kept ? "Remove bookmark" : "Bookmark this page",
        icon: kept ? (
          <StarOff size={12} strokeWidth={1.75} />
        ) : (
          <Star size={12} strokeWidth={1.75} />
        ),
        // L'étoile de la barre ne vaut que pour l'onglet affiché ; ici on range
        // n'importe lequel sans avoir à y aller d'abord.
        onSelect: () =>
          kept
            ? bookmarks.remove(projectId, t.url)
            : void bookmarks.add(projectId, t.url, t.title),
      },
      {
        label: "Copy address",
        icon: <Link size={12} strokeWidth={1.75} />,
        onSelect: () => void navigator.clipboard.writeText(t.url).catch(() => {}),
      },
    ];
  };

  return (
    <TabStrip
      items={tabs.map((t) => ({
        id: t.id,
        label: label(
          t.url,
          t.title,
          t.name,
          marks.find((b) => sameUrl(b.url, t.url))?.title ?? ""
        ),
        title: t.url,
      }))}
      active={tabs[active]?.id ?? ""}
      onSelect={(id) => void previewTabs.select(id)}
      onClose={(id) => void previewTabs.close(id)}
      onReorder={(id, to) => void previewTabs.move(id, to)}
      // Renommer ici nomme **cet onglet-ci**, et rien d'autre. Deux onglets sur
      // la même page pour deux essais différents doivent pouvoir porter deux
      // noms — un nom rangé sur l'adresse leur donnerait le même. Le nom du
      // lieu, lui, se donne sur l'accueil : l'autre geste, l'autre objet.
      onRename={(id, name) => void previewTabs.rename(id, name)}
      menuOf={menuOf}
      onCreate={open}
    >
      <button {...cn("add")} aria-label="New tab" onClick={open}>
        <Plus size={12} strokeWidth={2} />
      </button>
    </TabStrip>
  );
}
