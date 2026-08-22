import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronRight,
  ExternalLink,
  FolderOpen,
  RotateCw,
} from "lucide-react";
import getClassName from "../lib/classname";
import { ipc } from "../ipc";
import { useT } from "../i18n";
import { openDoc } from "../store/openDoc";
import { useContextMenu } from "./ContextMenu";
import styles from "./FileTree.module.scss";

const cn = getClassName(styles);

interface Entry {
  name: string;
  path: string;
  dir: boolean;
}

interface Listing {
  entries: Entry[];
  truncated: boolean;
}

/** La racine, dont le chemin est le vide. */
const ROOT = "";

/**
 * L'arbre des fichiers du projet.
 *
 * **Paresseux, et c'est tout le sujet.** On ne lit un dossier qu'au moment où
 * quelqu'un le déplie. C'est ce qui permet de ne rien cacher — `node_modules`
 * est là, comme dans n'importe quel explorateur — sans que le dépôt entier
 * traverse jusqu'à la page. Le refus écrit dans `documents` (« quatre mille
 * fichiers ne rentrent pas dans un choix ») visait une liste plate ; il ne vaut
 * pas contre un arbre qu'on ouvre un étage à la fois.
 *
 * **Rien n'est surveillé.** Un fichier créé dehors n'apparaît pas tout seul : il
 * faudrait un guetteur du système de fichiers, et ce n'est pas ce qu'on est en
 * train de faire. Replier puis déplier un dossier le relit, et le bouton en
 * tête relit tout ce qui est ouvert.
 */
export default function FileTree({ projectId }: { projectId: string }) {
  const t = useT();
  /** Le contenu des dossiers déjà lus, par chemin. */
  const [kids, setKids] = useState<Record<string, Listing>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState(false);

  const read = useCallback(
    async (path: string) => {
      try {
        const listing = await invoke<Listing>("project_dir", {
          project: projectId,
          path,
        });
        setKids((k) => ({ ...k, [path]: listing }));
        setFailed(false);
      } catch {
        // Un dossier illisible — droits, disque amovible — n'efface pas
        // l'arbre : la ligne reste, dépliée sur rien.
        setKids((k) => ({ ...k, [path]: { entries: [], truncated: false } }));
        if (path === ROOT) setFailed(true);
      }
    },
    [projectId]
  );

  // Le projet change dans la fenêtre : tout ce qui était lu appartenait à
  // l'autre. Sans cette remise à zéro, la racine du nouveau projet s'affichait
  // sous les dossiers dépliés du précédent.
  useEffect(() => {
    setKids({});
    setOpen(new Set());
    void read(ROOT);
  }, [projectId, read]);

  const toggle = (path: string) => {
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(path)) {
        next.delete(path);
        // Oublié en se refermant : rouvrir relit, et c'est la seule fraîcheur
        // qu'on offre sans guetteur.
        setKids((k) => {
          const { [path]: _gone, ...rest } = k;
          return rest;
        });
      } else {
        next.add(path);
        void read(path);
      }
      return next;
    });
  };

  const refresh = () => {
    const again = [ROOT, ...open];
    setKids({});
    for (const p of again) void read(p);
  };

  return (
    <div {...cn("FileTree")}>
      <div {...cn("head")}>
        <span {...cn("title")}>{t("files.tree")}</span>
        <button {...cn("act")} title={t("files.refresh")} onClick={refresh}>
          <RotateCw size={12} strokeWidth={1.75} />
        </button>
      </div>

      <div {...cn("body")}>
        {failed && <p {...cn("hint")}>{t("files.unreadable")}</p>}
        <Level
          projectId={projectId}
          listing={kids[ROOT]}
          kids={kids}
          open={open}
          depth={0}
          onToggle={toggle}
        />
      </div>
    </div>
  );
}

/**
 * Un étage, qui s'appelle lui-même pour le suivant.
 *
 * La récursion suit l'arbre plutôt qu'une liste aplatie qu'il faudrait
 * recalculer à chaque dépliage — et l'indentation devient un simple compteur
 * qu'on passe en descendant.
 */
function Level({
  projectId,
  listing,
  kids,
  open,
  depth,
  onToggle,
}: {
  projectId: string;
  listing: Listing | undefined;
  kids: Record<string, Listing>;
  open: Set<string>;
  depth: number;
  onToggle: (path: string) => void;
}) {
  const t = useT();
  if (!listing) return null;

  return (
    <>
      {listing.entries.map((e) => (
        <Row
          key={e.path}
          projectId={projectId}
          entry={e}
          depth={depth}
          open={open.has(e.path)}
          onToggle={onToggle}
        >
          {open.has(e.path) && (
            <Level
              projectId={projectId}
              listing={kids[e.path]}
              kids={kids}
              open={open}
              depth={depth + 1}
              onToggle={onToggle}
            />
          )}
        </Row>
      ))}
      {listing.truncated && (
        <p {...cn("hint")} style={{ paddingLeft: 10 + depth * 12 }}>
          {t("files.tooWide")}
        </p>
      )}
    </>
  );
}

function Row({
  projectId,
  entry,
  depth,
  open,
  onToggle,
  children,
}: {
  projectId: string;
  entry: Entry;
  depth: number;
  open: boolean;
  onToggle: (path: string) => void;
  children: React.ReactNode;
}) {
  const t = useT();

  // Les deux mêmes verbes que sur une ligne de diff, et c'est voulu : un fichier
  // se manipule pareil d'où qu'on le regarde.
  const menu = useContextMenu([
    {
      label: t("stream.openFile"),
      icon: <ExternalLink size={13} strokeWidth={1.75} />,
      onSelect: () => void ipc.openFile(projectId, entry.path),
    },
    {
      label: t("stream.revealFile"),
      icon: <FolderOpen size={13} strokeWidth={1.75} />,
      onSelect: () => void ipc.revealFile(projectId, entry.path),
    },
  ]);

  return (
    <>
      <button
        {...cn("row", { dir: entry.dir })}
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={() => (entry.dir ? onToggle(entry.path) : openDoc(entry.path))}
        onContextMenu={menu.open}
        title={entry.path}
      >
        {/* Le chevron n'est là que pour les dossiers, mais sa place est prise
            dans tous les cas : sans ça, les noms de fichiers se décalent d'un
            cran par rapport aux dossiers du même étage. */}
        <span {...cn("twist")}>
          {entry.dir && (
            <ChevronRight size={11} strokeWidth={2} {...cn("chevron", { open })} />
          )}
        </span>
        <span {...cn("name")}>{entry.name}</span>
      </button>
      {children}
      {menu.portal}
    </>
  );
}
