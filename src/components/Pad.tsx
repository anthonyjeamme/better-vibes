import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { Search } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { clearFind, findIn } from "../lib/findIn";
import { formatDoc, parseDoc } from "../lib/notedoc";
import { openUrl } from "../lib/browser";
import Composer, { type ComposerHandle } from "./composer/Composer";
import { useRefMenu } from "./composer/refMenu";
import styles from "./Pad.module.scss";

const cn = getClassName(styles);

export type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

/**
 * A paste is never a filed block here.
 *
 * In the message field, a wall of text becomes a file: the agent reads the disk
 * and a thousand lines in the middle of a request drown it. A note is the
 * opposite — a wall of text is exactly what you came to put there, and filing
 * it away would hide the thing you wanted to keep.
 */
const NEVER = { lines: Number.MAX_SAFE_INTEGER, chars: Number.MAX_SAFE_INTEGER };

/**
 * Un texte du dépôt qu'on écrit, quel qu'il soit.
 *
 * **Sorti des notes, tel quel**, le jour où un document du projet a voulu le
 * même éditeur. C'était la condition pour que « éditer un document » ne soit
 * pas un second éditeur à côté du premier : la recherche, l'arobase, le collage
 * d'une capture, l'enregistrement au repos de la frappe existaient déjà et
 * n'avaient aucune raison d'exister deux fois. Un comportement corrigé d'un
 * seul côté est un comportement qui diverge en silence.
 *
 * **Le pavé ne connaît pas le fichier**, et c'est la ligne de partage. Il reçoit
 * un texte et rend un texte ; c'est la surface qui l'accueille qui sait d'où il
 * vient, où il retourne, et ce que ça coûte de le sauver. Le fichier sur le
 * disque reste la vérité — un texte réécrit à la main, par un agent ou par une
 * autre machine se rouvre exactement comme il a été laissé, puisque rien n'est
 * gardé de notre côté.
 *
 * **Un pavé par fichier.** Il n'a aucune idée de ce qu'il éditait avant : donné
 * un autre `initial`, il le pose, mais un enregistrement encore en vol partirait
 * dans le nouveau fichier. Les surfaces le montent donc avec le chemin en `key`,
 * ce qui règle la question par la construction plutôt que par de la vigilance.
 */
export default function Pad({
  projectId,
  initial,
  save,
  onState,
  bare = false,
  placeholder,
}: {
  projectId: string;
  /**
   * Le texte tel qu'il est sur le disque, `null` tant qu'on ne l'a pas lu.
   *
   * La distinction compte : une page vide est un fichier vide, et poser un
   * document vide dans l'éditeur avant d'avoir lu enregistrerait ce vide
   * par-dessus le fichier une seconde plus tard.
   */
  initial: string | null;
  /** Enregistre, au repos de la frappe. Doit être stable d'un rendu à l'autre. */
  save: (text: string) => Promise<void>;
  /** Pour que la surface dise l'état d'enregistrement là où elle veut. */
  onState?: (state: SaveState, error: string | null) => void;
  /**
   * Sans cadre : dans un onglet, le panneau a déjà ses bords et un troisième
   * contour autour de l'éditeur ne délimiterait rien.
   */
  bare?: boolean;
  placeholder?: string;
}): ReactNode {
  const t = useT();
  const [state, setState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const loaded = useRef(false);
  const editor = useRef<ComposerHandle>(null);

  /**
   * Le texte se pose **une fois**, et une seule.
   *
   * Ce qui est écrit à l'écran est plus récent que ce qu'on nous redonne : une
   * surface qui range le texte enregistré dans son état nous le repasserait à
   * chaque sauvegarde, et le curseur repartirait au début toutes les secondes.
   * Pour rouvrir un autre fichier, on remonte le pavé — d'où la `key`.
   */
  useEffect(() => {
    if (initial === null || loaded.current) return;
    editor.current?.setDoc(parseDoc(initial));
    // **After** the document is in, never before: `setDoc` triggers an update,
    // and a pad marked dirty on opening would save itself over a file nobody
    // touched.
    loaded.current = true;
  }, [initial]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // L'état remonte par un effet et non depuis le rendu : une surface qui le
  // range dans un `useState` le recevrait pendant son propre rendu, ce que
  // React refuse.
  useEffect(() => {
    onState?.(state, error);
  }, [state, error, onState]);

  /**
   * Ce qu'on peut nommer, sur `@`.
   *
   * Le même geste que dans le champ des conversations, et le même appel : depuis
   * que l'arobase a remplacé la barre, plus personne n'a de raison de disputer
   * la touche à ce menu.
   */
  const refs = useRefMenu({ projectId, editor });

  const onKey = (e: KeyboardEvent) => {
    /**
     * Ctrl+F ouvre la recherche.
     *
     * **Dans le texte, pas dans la page.** Le raccourci du navigateur cherche
     * dans tout ce qui est affiché — les onglets, la barre du bas, le fil d'à
     * côté — et rend donc une réponse sans rapport avec la question. Ici il n'y
     * a qu'un texte, et c'est celui-là qu'on veut fouiller.
     */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
      setFinding("");
      setAt(0);
      return true;
    }
    return refs.onKey(e);
  };

  /**
   * Chercher dans le texte.
   *
   * `null` tant que la barre est fermée : « fermée » et « ouverte mais vide »
   * ne sont pas le même état, et les confondre rouvrirait la barre à chaque
   * effacement du champ.
   *
   * Le rang tourne — Entrée descend, Maj+Entrée remonte, et on repasse par le
   * début sans avoir à compter. `findIn` le ramène dans les bornes et nous rend
   * celui qu'il a retenu ; on le range, ce qui stabilise l'effet au tour
   * suivant.
   */
  const [finding, setFinding] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const [count, setCount] = useState(0);
  const area = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (finding === null) {
      clearFind();
      return;
    }
    const found = findIn(area.current, finding, at);
    setCount(found.count);
    if (found.count > 0 && found.at !== at) setAt(found.at);
  }, [finding, at]);

  // Le surlignage vit dans le document, pas dans ce composant : personne ne
  // l'effacerait si l'onglet disparaissait pendant qu'on cherche.
  useEffect(() => clearFind, []);

  const change = useCallback(() => {
    if (!loaded.current) return;
    setState("dirty");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const doc = editor.current?.readDoc();
      if (!doc) return;
      setState("saving");
      save(formatDoc(doc))
        .then(() => {
          setState("saved");
          setError(null);
        })
        .catch((e) => {
          setError(String(e));
          setState("error");
        });
    }, 600);
  }, [save]);

  /**
   * A pasted file lands beside the text and is named where the caret is — the
   * same route as an attachment in a message, the same folder, the same
   * command. Nothing new is invented for it, and the placing at the caret is
   * the editor's own: we hand back where the files went, it puts them there.
   */
  const take = useCallback(
    async (files: File[]) => {
      const paths: string[] = [];
      for (const f of files) {
        const path = await invoke<string>("attachment_write", {
          projectId,
          name: f.name || "collage.png",
          bytes: Array.from(new Uint8Array(await f.arrayBuffer())),
        }).catch((e) => {
          setError(String(e));
          return "";
        });
        if (path) paths.push(path);
      }
      return paths;
    },
    [projectId]
  );

  return (
    <div {...cn("Pad", { bare })}>
      {/* Posée par-dessus, en haut à droite : elle apparaît et disparaît, et
          rien de ce qu'on lit ne doit bouger d'un pixel quand elle le fait. */}
      {finding !== null && (
        <div {...cn("find")}>
          <Search size={11} strokeWidth={1.75} />
          <input
            {...cn("findBox")}
            autoFocus
            value={finding}
            placeholder={t("notes.find")}
            onChange={(e) => {
              setFinding(e.target.value);
              // Un mot neuf, une recherche neuve : garder le rang ferait
              // atterrir sur la douzième occurrence d'un autre mot.
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFinding(null);
                editor.current?.focus();
              } else if (e.key === "Enter") {
                e.preventDefault();
                setAt(at + (e.shiftKey ? -1 : 1));
              }
            }}
          />
          {/* Le compte plutôt qu'un simple « trouvé » : savoir qu'il y en a
              trente change ce qu'on fait ensuite. */}
          <span {...cn("findCount")}>
            {finding === ""
              ? ""
              : count === 0
                ? t("notes.findNone")
                : `${at + 1}/${count}`}
          </span>
        </div>
      )}

      <div {...cn("area", { bare })} ref={area}>
        <Composer
          handle={editor}
          initial={null}
          placeholder={placeholder}
          onText={change}
          // Pas d'envoi : ce qui est écrit ici est déjà arrivé. Absent plutôt
          // que vide, sinon Entrée est interceptée puis jetée, et n'écrit rien.
          onKey={onKey}
          onFiles={take}
          onBlob={async () => ""}
          onLeave={() => {}}
          // Où ça s'ouvre est le réglage du projet, exactement comme pour un
          // lien dans un déroulé de service : une seule règle, dans
          // `lib/browser`.
          onLink={(url) => void openUrl(projectId, url)}
          blobAt={NEVER}
        />
      </div>

      {refs.portal}
      {error && <div {...cn("error")}>{error}</div>}
    </div>
  );
}
