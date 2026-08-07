import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { NotebookPen, Search } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { clearFind, findIn } from "../lib/findIn";
import { formatDoc, parseDoc } from "../lib/notedoc";
import { openUrl } from "../lib/browser";
import Composer, { type ComposerHandle } from "./composer/Composer";
import { useRefMenu } from "./composer/refMenu";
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
    return refs.onKey(e);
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

      {refs.portal}
      {error && <div {...cn("error")}>{error}</div>}
    </div>
  );
}
