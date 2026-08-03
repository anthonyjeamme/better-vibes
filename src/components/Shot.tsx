import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import { createPortal } from "react-dom";
import getClassName from "../lib/classname";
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

function load(path: string, max: number): Promise<string> {
  const key = `${max}|${path}`;
  let p = cache.get(key);
  if (!p) {
    p = invoke<string>("file_thumb", { path, max });
    cache.set(key, p);
    // A failure isn't kept: the file may appear later, and a poisoned entry
    // would make it invisible for the rest of the session.
    p.catch(() => cache.delete(key));
  }
  return p;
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
}: {
  path: string;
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
  const [full, setFull] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let dead = false;
    void load(path, 300)
      .then((d) => !dead && setSrc(d))
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [path]);

  useEffect(() => {
    if (!open || full) return;
    let dead = false;
    void load(path, 2000)
      .then((d) => !dead && setFull(d))
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [open, full, path]);

  // Nothing while it decodes: a broken frame that then fills in is worse than a
  // beat of nothing, and the beat is short.
  //
  // **Inline is the exception**, and it has to be: the pill stands in the middle
  // of a sentence. Vanishing there would take a word out of what was written —
  // so it shows its name, with or without the picture.
  if (!src && !inline) return null;

  return (
    <>
      {inline ? (
        // A span holding two buttons rather than one button: looking at it and
        // removing it are two gestures, and a button can't live inside another.
        <span {...cn("pill", { removable: !!onRemove })}>
          <button {...cn("pillBody")} title={path} onClick={() => setOpen(true)}>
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
        <button {...cn("Shot")} title={path} onClick={() => setOpen(true)}>
          <img src={src} alt={baseName(path)} />
        </button>
      )}

      {open &&
        createPortal(
          // Its own layer rather than the shared modal: an image doesn't want a
          // title bar and padding, it wants the room. Click anywhere to close —
          // there is nothing else to do here.
          <div {...cn("lightbox")} onClick={() => setOpen(false)}>
            <button {...cn("shut")} aria-label="Close">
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
