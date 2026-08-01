import { Plus } from "lucide-react";
import getClassName from "../lib/classname";
import { previewTabs, usePreviewTabs } from "../store/previewTabs";
import TabStrip from "./TabStrip";
import styles from "./PreviewTabs.module.scss";

const cn = getClassName(styles);

/** Ce qu'on lit sur un onglet quand la page n'a pas encore dit son titre. */
function label(url: string, title: string) {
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
        label: label(t.url, t.title),
        title: t.url,
      }))}
      active={tabs[active]?.id ?? ""}
      onSelect={(id) => void previewTabs.select(id)}
      onClose={(id) => void previewTabs.close(id)}
      onReorder={(id, to) => void previewTabs.move(id, to)}
      onCreate={open}
    >
      <button {...cn("add")} aria-label="New tab" onClick={open}>
        <Plus size={12} strokeWidth={2} />
      </button>
    </TabStrip>
  );
}
