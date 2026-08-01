import { useEffect } from "react";
import { Plus } from "lucide-react";
import getClassName from "../lib/classname";
import { bookmarks, sameUrl, useBookmarks } from "../store/bookmarks";
import { previewTabs, usePreviewTabs } from "../store/previewTabs";
import TabStrip from "./TabStrip";
import styles from "./PreviewTabs.module.scss";

const cn = getClassName(styles);

/**
 * Ce qu'on lit sur un onglet, par ordre d'autorité.
 *
 * **Le nom qu'on a donné passe avant celui de la page.** C'est tout l'intérêt
 * de pouvoir renommer : `Ultima | Dashboard | v2.3.1 | staging` devient
 * « Admin — commandes », et le reste une bonne fois. À défaut, le `<title>` de
 * la page ; à défaut encore, son adresse.
 */
function label(url: string, title: string, mine: string) {
  if (mine.trim()) return mine.trim();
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
          marks.find((b) => sameUrl(b.url, t.url))?.title ?? ""
        ),
        title: t.url,
      }))}
      active={tabs[active]?.id ?? ""}
      onSelect={(id) => void previewTabs.select(id)}
      onClose={(id) => void previewTabs.close(id)}
      onReorder={(id, to) => void previewTabs.move(id, to)}
      // Renommer un onglet, c'est nommer **la page**, pas la fenêtre où elle
      // est ouverte. Le nom rejoint donc les favoris : il survit à la
      // fermeture, il revient si on rouvre l'adresse demain, et il s'affiche
      // sur l'accueil. Un onglet neuf n'a pas d'adresse à nommer.
      onRename={(id, name) => {
        const url = tabs.find((t) => t.id === id)?.url;
        if (url) bookmarks.rename(projectId, url, name);
      }}
      onCreate={open}
    >
      <button {...cn("add")} aria-label="New tab" onClick={open}>
        <Plus size={12} strokeWidth={2} />
      </button>
    </TabStrip>
  );
}
