import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, ImageOff, X } from "lucide-react";
import { createPortal } from "react-dom";
import getClassName from "../lib/classname";
import { useContextMenu } from "./ContextMenu";
import { baseName, niceName } from "../lib/path";
import { translate } from "../i18n";
import styles from "./Shot.module.scss";

const cn = getClassName(styles);

/**
 * The thumbnails already asked for, by path and size.
 *
 * A transcript can carry twenty images and re-renders on every token: without
 * this, each one would be decoded again, several times a second, on a
 * background thread that has better things to do.
 */
const cache = new Map<string, Promise<string>>();

/**
 * `projectId` : un chemin relatif — celui qu'un agent écrit, `captures/a.png` —
 * se lit depuis la racine de ce projet. Sans lui, seul un chemin absolu mène
 * quelque part.
 */
function load(path: string, max: number, projectId?: string): Promise<string> {
  const key = `${max}|${projectId ?? ""}|${path}`;
  let p = cache.get(key);
  if (!p) {
    p = invoke<string>("file_thumb", { path, max, projectId });
    cache.set(key, p);
    // A failure isn't kept: the file may appear later, and a poisoned entry
    // would make it invisible for the rest of the session.
    p.catch(() => cache.delete(key));
  }
  return p;
}

/**
 * Long enough not to fire on a mouse crossing the screen, short enough that it
 * feels like looking rather than like asking. Below two hundred it flickers
 * along a row of thumbnails; above five hundred you have already clicked.
 */
const AFTER = 320;

/** What the peek asks for. Bigger than the chip, smaller than the lightbox. */
const PEEK = 900;

/**
 * The picture, bigger, while the pointer rests on it.
 *
 * **It is not the lightbox, and that is the point.** The lightbox is a place
 * you go: it takes the screen, it has to be closed, and closing it puts you
 * back where you were only if you were lucky. That round trip is worth it when
 * the detail is what you came for. It is far too much for the question actually
 * asked twenty times an hour — *is this the right screenshot?*
 *
 * So: no click, no state to undo, nothing to close. You move away and it is
 * gone. `pointer-events: none` throughout — a preview that could be hovered
 * would be a thing to interact with, and it would sit between you and what you
 * were doing.
 *
 * Measured then placed, like the house menu: the panel is rendered invisible in
 * a corner, its real size is read, and only then is it put beside the thumbnail
 * — an image's size isn't known before it is decoded, so nothing can be
 * computed in advance.
 */
function Peek({
  path,
  from,
  projectId,
}: {
  path: string;
  from: DOMRect;
  projectId?: string;
}) {
  const [src, setSrc] = useState("");
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let dead = false;
    void load(path, PEEK, projectId)
      .then((d) => !dead && setSrc(d))
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [path, projectId]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !src) return;
    const M = 10;
    const GAP = 8;
    const r = el.getBoundingClientRect();

    // Beside rather than below: a thumbnail sits in a column of text, and the
    // room is horizontal. We take the side with the most of it.
    const right = window.innerWidth - from.right - GAP - M;
    const left = from.left - GAP - M;
    const x =
      r.width <= right || right >= left ? from.right + GAP : from.left - r.width - GAP;

    // Centred on the thumbnail, then brought back into the frame: the eye is
    // on the small picture, the big one has to open around it.
    const y = from.top + from.height / 2 - r.height / 2;

    el.style.left = `${Math.max(M, Math.min(x, window.innerWidth - r.width - M))}px`;
    el.style.top = `${Math.max(M, Math.min(y, window.innerHeight - r.height - M))}px`;
    el.style.visibility = "visible";
  }, [src, from]);

  // Nothing while it decodes. A frame that appears empty then fills in is the
  // flicker this whole thing exists to avoid.
  if (!src) return null;

  return createPortal(
    <div {...cn("peek")} ref={box}>
      <img src={src} alt={baseName(path)} />
      {/* Le nom **dans** l'aperçu, et plus en infobulle native.
       *
       * Le `title` du navigateur s'ouvrait par-dessus l'image au bout d'une
       * seconde : une boîte grise, au ras du curseur, exactement sur ce qu'on
       * était venu regarder. On ne peut ni la placer ni la retarder — c'est le
       * système qui la dessine. Donc on ne la demande plus, et l'identité que
       * le chemin donnait se lit ici, sous la vignette agrandie. */}
      <span {...cn("peekName")}>{baseName(path)}</span>
    </div>,
    document.body
  );
}

/**
 * An attached image, in the transcript.
 *
 * A path told you nothing: re-reading a thread, “did I send the right
 * screenshot?” is exactly the question a line of text cannot answer. The
 * thumbnail answers it without a click, and the click gives the full size for
 * the times when the detail is the point.
 */
export default function Shot({
  path,
  inline = false,
  onRemove,
  projectId,
}: {
  path: string;
  /** Pour lire un chemin relatif depuis la racine du projet — voir `load`. */
  projectId?: string;
  /**
   * Named inside a sentence rather than standing on its own line.
   *
   * A block is the image; a pill is a **mention** of it. Same file, same
   * lightbox, but it has to hold in the flow of a line — so a thumbnail the
   * height of the text, and the name, which is what identifies it there.
   */
  inline?: boolean;
  /**
   * Given only while the message is still being written.
   *
   * A sent message can't be unsent: the same pill in the transcript has no
   * cross, and that difference is the whole point — the cross says “this is
   * still yours”.
   */
  onRemove?: () => void;
}) {
  const [src, setSrc] = useState("");
  /** Le fichier n'a pas pu être lu : absent, ou pas une image. */
  const [lost, setLost] = useState(false);
  const [full, setFull] = useState("");
  const [open, setOpen] = useState(false);

  /**
   * Where the pointer is resting, when it is.
   *
   * The rectangle rather than a boolean: the peek is drawn in a portal on
   * `body`, so it has to be told where the thumbnail was. Read at the moment of
   * the gesture — reading it later would give the position after a scroll.
   */
  const [at, setAt] = useState<DOMRect | null>(null);
  const waiting = useRef<number | undefined>(undefined);

  const leave = () => {
    window.clearTimeout(waiting.current);
    setAt(null);
  };

  const rest = (e: React.PointerEvent) => {
    // A finger doesn't hover: on touch, the tap is the gesture, and a preview
    // that appeared on press would fight the lightbox it is about to open.
    if (e.pointerType !== "mouse" || open) return;
    const rect = e.currentTarget.getBoundingClientRect();
    window.clearTimeout(waiting.current);
    waiting.current = window.setTimeout(() => setAt(rect), AFTER);
  };

  // Scrolling moves the thumbnail and leaves the peek where it was, pointing at
  // nothing. Cheaper to drop it than to follow: you scrolled, you left.
  useEffect(() => {
    if (!at) return;
    const go = () => leave();
    window.addEventListener("scroll", go, true);
    window.addEventListener("wheel", go, { passive: true });
    return () => {
      window.removeEventListener("scroll", go, true);
      window.removeEventListener("wheel", go);
    };
  }, [at]);

  // Nothing survives the component: a thumbnail that disappears mid-wait —
  // a tab closing, a transcript trimmed — must not fire afterwards.
  useEffect(() => () => window.clearTimeout(waiting.current), []);

  /** The full size takes over: two pictures of the same thing is one too many. */
  const enlarge = () => {
    leave();
    setOpen(true);
  };

  /**
   * Emporter l'image — **et sa référence, dans le même geste**.
   *
   * Le presse-papier porte plusieurs formes d'une même chose, et celui qui colle
   * prend celle qu'il comprend. C'est exactement ce qu'il faut ici, parce que
   * les deux usages ne veulent pas la même :
   *
   *   - **dehors** — un ticket, une conversation ailleurs — il faut les pixels,
   *     un chemin ne voulant rien dire hors du dépôt ;
   *   - **dedans** — un autre message, une note — il faut le chemin. Recoller
   *     les pixels écrirait un second fichier dans `attachments/` : un doublon,
   *     et dégradé par-dessus le marché, puisque `file_thumb` ré-encode à deux
   *     mille pixels. Le champ préfère donc le chemin (voir `Composer`), et le
   *     même fichier est réemployé.
   *
   * `file_thumb` rend toujours du `data:image/png` — il ré-encode quel que soit
   * le format d'origine — et c'est le seul type d'image que Chromium accepte
   * dans un `ClipboardItem`. On a exactement ce qu'il faut sous la main.
   */
  const copy = async () => {
    const url = await load(path, 2000, projectId);
    const pixels = await (await fetch(url)).blob();
    await navigator.clipboard.write([
      new ClipboardItem({
        [pixels.type]: pixels,
        "text/plain": new Blob([path], { type: "text/plain" }),
      }),
    ]);
  };

  const menu = useContextMenu([
    {
      label: translate("shot.copy"),
      icon: <Copy size={13} strokeWidth={1.75} />,
      onSelect: () => void copy().catch(() => {}),
    },
  ]);

  useEffect(() => {
    let dead = false;
    setLost(false);
    void load(path, 300, projectId)
      .then((d) => !dead && setSrc(d))
      .catch(() => !dead && setLost(true));
    return () => {
      dead = true;
    };
  }, [path, projectId]);

  useEffect(() => {
    if (!open || full) return;
    let dead = false;
    void load(path, 2000, projectId)
      .then((d) => !dead && setFull(d))
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [open, full, path, projectId]);

  // Nothing while it decodes: a broken frame that then fills in is worse than a
  // beat of nothing, and the beat is short.
  //
  // **Inline is the exception**, and it has to be: the pill stands in the middle
  // of a sentence. Vanishing there would take a word out of what was written —
  // so it shows its name, with or without the picture.
  //
  // **Un fichier absent se dit**, lui : un agent annonce une capture qu'il n'a
  // pas écrite, ou l'a effacée depuis — rien du tout ferait croire qu'elle
  // charge encore, un lien mort ferait cliquer pour rien.
  if (lost && !inline) {
    return (
      <span {...cn("lost")} title={path}>
        <ImageOff size={13} strokeWidth={1.75} />
        <span>{translate("shot.missing")}</span>
        <code>{niceName(path)}</code>
      </span>
    );
  }
  if (!src && !inline) return null;

  return (
    <>
      {/* Le menu est posé sur les deux formes, et c'est ce qui fait qu'il
          marche partout : la pastille en ligne et la vignette pleine sont les
          deux seules façons d'afficher une image, dans une note comme dans un
          fil ou dans le champ. Une seule pose, trois écrans. */}
      {inline ? (
        // A span holding two buttons rather than one button: looking at it and
        // removing it are two gestures, and a button can't live inside another.
        <span {...cn("pill", { removable: !!onRemove })} onContextMenu={menu.open}>
          <button
            {...cn("pillBody")}
            onClick={enlarge}
            onPointerEnter={rest}
            onPointerLeave={leave}
          >
            {src && <img src={src} alt="" />}
            <span {...cn("pillName")}>{niceName(path)}</span>
          </button>
          {onRemove && (
            <button {...cn("pillX")} onClick={onRemove} title={translate("common.remove")}>
              <X size={10} strokeWidth={2.5} />
            </button>
          )}
        </span>
      ) : (
        <button
          {...cn("Shot")}
          onClick={enlarge}
          onContextMenu={menu.open}
          onPointerEnter={rest}
          onPointerLeave={leave}
        >
          <img src={src} alt={baseName(path)} />
        </button>
      )}
      {menu.portal}

      {at && !open && <Peek path={path} from={at} projectId={projectId} />}

      {open &&
        createPortal(
          // Its own layer rather than the shared modal: an image doesn't want a
          // title bar and padding, it wants the room. Click anywhere to close —
          // there is nothing else to do here.
          <div {...cn("lightbox")} onClick={() => setOpen(false)}>
            <button {...cn("shut")} aria-label={translate("common.close")}>
              <X size={16} strokeWidth={2} />
            </button>
            {(full || src) && <img src={full || src} alt={baseName(path)} />}
            <span {...cn("name")}>{baseName(path)}</span>
          </div>,
          document.body
        )}
    </>
  );
}
