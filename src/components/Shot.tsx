import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronLeft, ChevronRight, Copy, ImageOff, X } from "lucide-react";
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
 * La conversation dont on lit le fil. Un chemin s'y comprend depuis **son**
 * dossier de travail, et un nom seul se cherche aussi dans ses fichiers
 * temporaires — d'où le contexte : la vignette est à cinq composants du fil.
 */
export const ShotConversation = createContext<string | undefined>(undefined);

/**
 * `projectId` : un chemin relatif — celui qu'un agent écrit, `captures/a.png` —
 * se lit depuis ce projet (`find`, côté Rust). Sans lui, seul un chemin absolu
 * mène quelque part.
 */
function load(path: string, max: number, projectId?: string, conversation?: string): Promise<string> {
  const key = `${max}|${projectId ?? ""}|${conversation ?? ""}|${path}`;
  let p = cache.get(key);
  if (!p) {
    p = invoke<string>("file_thumb", { path, max, projectId, conversation });
    cache.set(key, p);
    // A failure isn't kept: the file may appear later, and a poisoned entry
    // would make it invisible for the rest of the session.
    p.catch(() => cache.delete(key));
  }
  return p;
}

/** La date de chaque fichier qu'on nous a donnée, par chemin. */
const stamps = new Map<string, number>();

/**
 * Ces images ont peut-être été réécrites **sous le même nom** : on oublie les
 * vignettes de celles dont la date a bougé.
 *
 * À appeler avant de les dessiner, et avec la date dans la `key` du `Shot` —
 * c'est elle qui le fait relire.
 */
export function refreshShots(files: { path: string; stamp: number }[]) {
  for (const { path, stamp } of files) {
    const known = stamps.get(path);
    stamps.set(path, stamp);
    if (known === undefined || known === stamp) continue;
    for (const key of cache.keys()) if (key.endsWith(`|${path}`)) cache.delete(key);
  }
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
  conversation,
}: Pic & { from: DOMRect }) {
  const [src, setSrc] = useState("");
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let dead = false;
    void load(path, PEEK, projectId, conversation)
      .then((d) => !dead && setSrc(d))
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [path, projectId, conversation]);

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


/** Une image de la visionneuse : ce qu'il faut pour la relire. */
type Pic = { path: string; projectId?: string; conversation?: string };

/**
 * Le défilant qui contient la vignette — le fil, ou sa case dans la grille.
 *
 * C'est lui qui borne « les images de la conversation » : deux fils côte à
 * côte ont chacun le leur, et la visionneuse ne passe pas de l'un à l'autre.
 */
function scopeOf(el: Element): ParentNode {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return document;
}

/**
 * Les images voisines, dans l'ordre où on les lit, lues **dans la page** au
 * moment du geste plutôt que tenues dans un registre : ce qui est affiché est
 * exactement ce qu'on peut parcourir, ni plus ni moins. Un même fichier montré
 * deux fois (pastille puis vignette) ne compte qu'une fois.
 */
function galleryFrom(el: Element, self: Pic): { pics: Pic[]; at: number } {
  const seen = new Set<string>();
  const pics: Pic[] = [];
  for (const n of scopeOf(el).querySelectorAll<HTMLElement>("[data-shot]")) {
    const path = n.dataset.shot!;
    if (seen.has(path)) continue;
    seen.add(path);
    pics.push({ path, projectId: n.dataset.shotProject || undefined, conversation: n.dataset.shotConversation || undefined });
  }
  const at = pics.findIndex((p) => p.path === self.path);
  return at < 0 ? { pics: [self], at: 0 } : { pics, at };
}

/** Un balayage, c'est au moins ça en largeur — et plus large que haut. */
const SWIPE = 50;

/**
 * La visionneuse : l'image en grand, et ses voisines du fil à portée de main.
 *
 * Précédent / suivant par les boutons sur les bords, les flèches du clavier,
 * ou un balayage du doigt. Échap ou un clic sur le fond referme.
 */
function Viewer({ pics, start, onClose }: { pics: Pic[]; start: number; onClose: () => void }) {
  const [at, setAt] = useState(start);
  const [shown, setShown] = useState<{ path: string; src: string } | null>(null);
  const pic = pics[at];
  const many = pics.length > 1;
  const step = (d: number) => setAt((i) => (i + d + pics.length) % pics.length);

  useEffect(() => {
    let dead = false;
    // La vignette d'abord si elle est là (déjà en cache), la pleine taille ensuite.
    void load(pic.path, 300, pic.projectId, pic.conversation)
      .then((d) => !dead && setShown((s) => (s?.path === pic.path ? s : { path: pic.path, src: d })))
      .catch(() => {});
    void load(pic.path, 2000, pic.projectId, pic.conversation)
      .then((d) => !dead && setShown({ path: pic.path, src: d }))
      .catch(() => {});
    // Les voisines se préparent pendant qu'on regarde celle-ci.
    if (many) {
      for (const d of [1, -1]) {
        const n = pics[(at + d + pics.length) % pics.length];
        void load(n.path, 2000, n.projectId, n.conversation).catch(() => {});
      }
    }
    return () => {
      dead = true;
    };
  }, [at, pic.path, pic.projectId, pic.conversation]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft" && many) step(-1);
      else if (e.key === "ArrowRight" && many) step(1);
      else return;
      // Capturées ici : la flèche ne doit pas déplacer le curseur du champ
      // dessous, ni Échap fermer la fenêtre qui porte le fil.
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [many, onClose]);

  const touch = useRef<{ x: number; y: number } | null>(null);
  /** Un balayage vient de finir : le clic qui le suit ne referme pas. */
  const swiped = useRef(false);

  const img = shown?.path === pic.path ? shown.src : "";

  return createPortal(
    <div
      {...cn("lightbox")}
      onClick={() => {
        if (swiped.current) swiped.current = false;
        else onClose();
      }}
      onTouchStart={(e) => {
        const t = e.touches[0];
        touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
      }}
      onTouchEnd={(e) => {
        const from = touch.current;
        touch.current = null;
        if (!from || !many) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - from.x;
        const dy = t.clientY - from.y;
        if (Math.abs(dx) < SWIPE || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        swiped.current = true;
        // Le clic synthétique ne suit pas toujours un balayage : on ne garde
        // pas la marque au-delà de ce geste.
        window.setTimeout(() => (swiped.current = false), 400);
        step(dx < 0 ? 1 : -1);
      }}
    >
      <button {...cn("shut")} aria-label={translate("common.close")}>
        <X size={16} strokeWidth={2} />
      </button>
      {many && (
        <>
          <button
            {...cn("nav", { prev: true })}
            aria-label={translate("shot.prev")}
            onClick={(e) => {
              e.stopPropagation();
              step(-1);
            }}
          >
            <ChevronLeft size={22} strokeWidth={2} />
          </button>
          <button
            {...cn("nav", { next: true })}
            aria-label={translate("shot.next")}
            onClick={(e) => {
              e.stopPropagation();
              step(1);
            }}
          >
            <ChevronRight size={22} strokeWidth={2} />
          </button>
        </>
      )}
      {img && <img src={img} alt={baseName(pic.path)} />}
      <span {...cn("name")}>
        {baseName(pic.path)}
        {many && ` · ${at + 1} / ${pics.length}`}
      </span>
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
  const conversation = useContext(ShotConversation);
  const [src, setSrc] = useState("");
  /** Le fichier n'a pas pu être lu : absent, ou pas une image. */
  const [lost, setLost] = useState(false);
  /** La visionneuse ouverte depuis cette vignette, et ce qu'elle parcourt. */
  const [gallery, setGallery] = useState<{ pics: Pic[]; at: number } | null>(null);
  const open = !!gallery;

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
  const enlarge = (e: React.MouseEvent) => {
    leave();
    setGallery(galleryFrom(e.currentTarget, { path, projectId, conversation }));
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
    const url = await load(path, 2000, projectId, conversation);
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
    void load(path, 300, projectId, conversation)
      .then((d) => !dead && setSrc(d))
      .catch(() => !dead && setLost(true));
    return () => {
      dead = true;
    };
  }, [path, projectId, conversation]);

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
        <span>{translate("shot.missing")} :</span>
        <code>{path}</code>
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
            data-shot={path}
            data-shot-project={projectId}
            data-shot-conversation={conversation}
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
          data-shot={path}
          data-shot-project={projectId}
          data-shot-conversation={conversation}
          onClick={enlarge}
          onContextMenu={menu.open}
          onPointerEnter={rest}
          onPointerLeave={leave}
        >
          <img src={src} alt={baseName(path)} />
        </button>
      )}
      {menu.portal}

      {at && !open && <Peek path={path} from={at} projectId={projectId} conversation={conversation} />}

      {gallery && (
        <Viewer pics={gallery.pics} start={gallery.at} onClose={() => setGallery(null)} />
      )}
    </>
  );
}
