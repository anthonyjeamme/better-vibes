import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CornerDownLeft, FileCode } from "lucide-react";
import getClassName from "../lib/classname";
import { baseName } from "../lib/path";
import { useT } from "../i18n";
import { openDoc } from "../store/openDoc";
import Modal from "./Modal";
import styles from "./FileFinder.module.scss";

const cn = getClassName(styles);

/** Ce qu'on montre à la fois. Au-delà, on affine — on ne fait pas défiler. */
const MOST = 60;

interface Files {
  paths: string[];
  truncated: boolean;
}

/**
 * Le rang d'un chemin pour ce qui a été tapé, ou `-1` s'il ne correspond pas.
 *
 * **Chaque mot doit être quelque part**, dans n'importe quel ordre : on tape
 * `stream tsx` ou `tsx stream`, on tombe sur le même fichier. C'est la règle de
 * `refable.matching`, et la reprendre garde un seul comportement de recherche
 * dans l'application.
 *
 * Ce qui s'y ajoute ici, et qui change tout à l'usage : **le nom du fichier
 * l'emporte sur le dossier**. Sans ça, taper `stream` sur ce dépôt remonte
 * d'abord une poignée de fichiers rangés dans un dossier `stream/`, et
 * `Stream.tsx` — celui qu'on voulait — arrive après. Un rang plus bas se lit
 * mieux.
 */
function rank(path: string, words: string[]): number {
  const hay = path.toLowerCase();
  const name = baseName(path).toLowerCase();
  let score = 0;
  for (const w of words) {
    const at = name.indexOf(w);
    if (at === 0) continue; // le nom commence par le mot : le meilleur cas
    if (at > 0) score += 1;
    else if (hay.includes(w)) score += 2; // seulement dans le chemin
    else return -1;
  }
  // À égalité, le chemin le plus court : il est plus près de la racine, donc
  // plus probablement celui qu'on nomme de mémoire.
  return score * 1000 + Math.min(path.length, 999);
}

/**
 * `Ctrl+P` : trouver un fichier en le nommant.
 *
 * **Une palette, pas un explorateur.** L'arbre reste à faire et il répond à un
 * autre besoin — déposer, ranger, voir ce qu'il y a. Celui-ci répond à « ouvre
 * le fichier dont je connais le nom », et pour ça un arbre est le mauvais outil :
 * il demande de savoir où c'est.
 *
 * Ce qu'elle ouvre est l'onglet document, celui-là même où un chemin cliqué
 * dans un fil s'ouvre déjà (`store/openDoc`). Un fichier n'a donc pas deux
 * façons d'être à l'écran selon la porte qu'on a prise.
 */
export default function FileFinder({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [all, setAll] = useState<Files | null>(null);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void invoke<Files>("project_files", { project: projectId })
      .then(setAll)
      // Un projet qu'on ne sait pas lire ne mérite pas une alerte : la palette
      // reste ouverte et vide, ce qui dit déjà qu'il n'y a rien à choisir.
      .catch(() => setAll({ paths: [], truncated: false }));
  }, [projectId]);

  const shown = useMemo(() => {
    const paths = all?.paths ?? [];
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return paths.slice(0, MOST);
    return paths
      .map((p) => ({ p, r: rank(p, words) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r)
      .slice(0, MOST)
      .map((x) => x.p);
  }, [all, query]);

  // Le curseur revient en tête dès que la liste change : le garder au rang 12
  // pendant qu'on tape le ferait désigner un fichier qu'on n'a pas regardé, et
  // Entrée ouvrirait celui-là.
  useEffect(() => setAt(0), [query]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>("[data-on='true']")
      ?.scrollIntoView({ block: "nearest" });
  }, [at]);

  const choose = (path: string) => {
    openDoc(path);
    onClose();
  };

  return (
    <Modal title={t("files.find")} subtitle={t("files.findHint")} onClose={onClose} fill>
      <div {...cn("FileFinder")}>
        <input
          {...cn("field")}
          autoFocus
          value={query}
          placeholder={t("files.placeholder")}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setAt((i) => Math.min(i + 1, shown.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setAt((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter" && shown[at]) {
              e.preventDefault();
              choose(shown[at]);
            }
          }}
        />

        {all === null && <p {...cn("hint")}>{t("files.reading")}</p>}

        {all !== null && shown.length === 0 && (
          <p {...cn("hint")}>{t("common.nothing")}</p>
        )}

        <div {...cn("list")} ref={list}>
          {shown.map((p, i) => (
            <button
              key={p}
              {...cn("item", { on: i === at })}
              data-on={i === at}
              // `mouseMove` et non `mouseEnter` : la liste défile sous un
              // curseur immobile quand on tient la flèche, et `enter` seul
              // déplaçait alors la sélection sans que personne n'ait bougé.
              onMouseMove={() => setAt(i)}
              onClick={() => choose(p)}
            >
              <FileCode size={12} strokeWidth={1.75} />
              <span {...cn("name")}>{baseName(p)}</span>
              <span {...cn("dir")}>{p}</span>
              {i === at && <CornerDownLeft size={12} strokeWidth={1.75} />}
            </button>
          ))}
        </div>

        {/* Dit seulement quand c'est vrai, et c'est presque toujours faux : un
            plafond silencieux ferait croire qu'un fichier n'existe pas. */}
        {all?.truncated && <p {...cn("hint")}>{t("files.truncated")}</p>}
      </div>
    </Modal>
  );
}
