import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ListTodo, MessagesSquare, NotebookPen, Search } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { clearFind, findIn } from "../lib/findIn";
import { formatDoc, parseDoc } from "../lib/notedoc";
import { openUrl } from "../lib/browser";
import { matching, refables, type Refable } from "../lib/refable";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import Composer, { type ComposerHandle } from "./composer/Composer";
import styles from "./Notes.module.scss";

const cn = getClassName(styles);

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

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
 * Scratch notes — capturing costs nothing.
 *
 * No form, no required field, no imposed structure. You write anything, it
 * saves itself into `<project>/.better-vibes/notes.md`.
 *
 * **The same editor as the message field**, and that is the whole change. It
 * was a `textarea`, so a screenshot could not go in — while a screenshot is
 * precisely what a note is often about: the thing you saw and want to come back
 * to. Rebuilding a second way of pasting an image, beside the one that already
 * works, would have been two behaviours to keep in step for one gesture.
 *
 * What it costs: the editor is Lexical, and a note reopens through `setDoc`
 * rather than through a serialised state. That's deliberate — the file on disk
 * is the truth, not our editor's idea of it. A note edited by hand, by an agent
 * or by another machine reopens exactly as it was left.
 */
export default function Notes({
  projectId,
  bare = false,
}: {
  projectId: string;
  /**
   * Dans un onglet qui s'appelle déjà « Notes ».
   *
   * Le carnet y était annoncé trois fois : le nom de l'onglet, le titre du
   * panneau, et un cadre autour de l'éditeur à l'intérieur d'un cadre. On
   * garde ce qui informe — l'état d'enregistrement, le trombone — et on retire
   * ce qui répète. Dans le tiroir latéral, où rien d'autre ne le nomme, le
   * titre reste.
   */
  bare?: boolean;
}) {
  const t = useT();
  const [state, setState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const loaded = useRef(false);
  const editor = useRef<ComposerHandle>(null);

  useEffect(() => {
    loaded.current = false;
    let alive = true;
    invoke<string>("read_notes", { id: projectId })
      .then((md) => {
        if (!alive) return;
        editor.current?.setDoc(parseDoc(md));
        // **After** the document is in, never before: `setDoc` triggers an
        // update, and a pad marked dirty on opening would save itself over a
        // file nobody touched.
        loaded.current = true;
      })
      .catch((e) => {
        if (!alive) return;
        setError(String(e));
        setState("error");
      });
    return () => {
      alive = false;
      window.clearTimeout(timer.current);
    };
  }, [projectId]);

  /**
   * Ce qu'on peut nommer dans une note, et le mot tapé depuis le `/`.
   *
   * La liste est relue à chaque ouverture : une tâche change d'état, une
   * conversation est renommée, et une liste gardée en mémoire proposerait les
   * titres d'hier. Deux lectures de fichier sur une frappe — le disque n'est
   * devant rien.
   */
  const [choices, setChoices] = useState<Refable[] | null>(null);
  const [typed, setTyped] = useState("");

  /** Quarante au plus : au-delà, on cherche par le clavier, pas par l'œil. */
  const shown = matching(choices ?? [], typed).slice(0, 40);

  const items: ContextMenuItem[] = shown.map((r) => ({
    label: r.label,
    icon:
      r.kind === "task" ? (
        <ListTodo size={12} strokeWidth={1.75} />
      ) : (
        <MessagesSquare size={12} strokeWidth={1.75} />
      ),
    onSelect: () => {
      // Ce qu'on a tapé s'en va avec le choix : la barre et le mot ont servi à
      // trouver, ils n'ont rien à faire dans le texte.
      editor.current?.dropTyped(typed.length + 1);
      editor.current?.insertRef(r.path, r.label);
      setChoices(null);
    },
  }));

  const pick = useContextMenu(items, { onClose: () => setChoices(null) });
  const openMenu = useRef(false);
  openMenu.current = choices !== null;

  /**
   * `/` propose ce qu'on peut nommer ; ce qui suit affine.
   *
   * **Seulement en début de mot**, jamais au milieu : une note est pleine de
   * `et/ou`, de `24/08` et de chemins, et un menu qui s'ouvre là est un menu
   * qu'on referme. La barre continue de s'écrire — on ne détourne pas une
   * touche, on ajoute une proposition à côté d'elle, et si on l'ignore il ne
   * s'est rien passé.
   */
  const onKey = (e: KeyboardEvent) => {
    /**
     * Ctrl+F ouvre la recherche.
     *
     * **Dans la note, pas dans la page.** Le raccourci du navigateur cherche
     * dans tout ce qui est affiché — les onglets, la barre du bas, le fil d'à
     * côté — et rend donc une réponse sans rapport avec la question. Ici il n'y
     * a qu'un texte, et c'est celui-là qu'on veut fouiller.
     */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
      setFinding("");
      setAt(0);
      return true;
    }
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const at = editor.current?.caret();
      if (at && at.before && !/\s/.test(at.before)) return false;
      setTyped("");
      void refables(projectId).then((list) => {
        if (list.length === 0) return;
        setChoices(list);
        const now = editor.current?.caret() ?? at;
        if (now) pick.openAt(now.x, now.y + 4);
      });
      return false;
    }

    if (!openMenu.current) return false;

    // Une espace clôt la recherche : on cherche un titre, pas une phrase, et
    // continuer à écrire est la façon la plus naturelle de dire « laisse-moi ».
    // Échap n'est pas ici : le menu le prend en capture, avant nous, et nous
    // rappelle par `onClose`. Le traiter aux deux endroits, c'est le traiter
    // deux fois.
    if (e.key === " ") {
      setChoices(null);
      return false;
    }
    // Les touches que le menu s'est réservées ne doivent pas venir grossir le
    // mot cherché : elles ne sont pas de la frappe, elles sont de la navigation.
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") {
      return false;
    }
    if (e.key === "Backspace") {
      if (!typed) setChoices(null);
      else setTyped(typed.slice(0, -1));
      return false;
    }
    if (e.key.length === 1) setTyped(typed + e.key);
    return false;
  };

  /**
   * Chercher dans la note.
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
  const box = useRef<HTMLInputElement>(null);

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
      invoke("write_notes", { id: projectId, content: formatDoc(doc) })
        .then(() => {
          setState("saved");
          setError(null);
        })
        .catch((e) => {
          setError(String(e));
          setState("error");
        });
    }, 600);
  }, [projectId]);

  /**
   * A pasted file lands beside the note and is named where the caret is — the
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

  const said =
    state === "dirty"
      ? "…"
      : state === "saving"
        ? t("notes.saving")
        : state === "saved"
          ? t("notes.saved")
          : state === "error"
            ? t("notes.failed")
            : "";

  return (
    <div {...cn(":panel", "Notes", { bare })}>
      {/* Dans un onglet, le titre est sur l'onglet : il ne reste rien à mettre
          dans une barre, donc il n'y a plus de barre. */}
      {!bare && (
        <div {...cn(":panel-title")}>
          <NotebookPen size={12} strokeWidth={1.75} />
          {t("notes.title")}
          <span {...cn("state", { state })}>{said}</span>
        </div>
      )}

      {/* Posée par-dessus, en haut à droite : elle apparaît et disparaît, et
          rien de ce qu'on lit ne doit bouger d'un pixel quand elle le fait. */}
      {finding !== null && (
        <div {...cn("find")}>
          <Search size={11} strokeWidth={1.75} />
          <input
            {...cn("findBox")}
            ref={box}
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
          // Pas de texte de substitution : une page blanche dans un onglet qui
          // s'appelle « Notes » n'a pas besoin qu'on lui explique ce qu'elle
          // est. Il ne servait qu'à occuper le vide, et il l'occupait mal.
          onText={change}
          // Pas d'envoi : une note est déjà arrivée. Absent plutôt que vide,
          // sinon Entrée est interceptée puis jetée, et n'écrit rien.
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

      {pick.portal}
      {error && <div {...cn("error")}>{error}</div>}
    </div>
  );
}
