import { useEffect } from "react";
import { Plus } from "lucide-react";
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
      onCreate={open}
    >
      <button {...cn("add")} aria-label="New tab" onClick={open}>
        <Plus size={12} strokeWidth={2} />
      </button>
    </TabStrip>
  );
}
