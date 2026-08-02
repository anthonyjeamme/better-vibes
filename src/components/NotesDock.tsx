import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NotebookPen, X } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Notes from "./Notes";
import styles from "./NotesDock.module.scss";

const cn = getClassName(styles);

const MIN = 240;
const MAX = 900;

/**
 * The scratch pad, pulled out from the side rather than stacked in the column.
 *
 * It was wedged under the services and the repository, at a fixed height, in a
 * column that wasn't its own: you write notes while thinking, not while
 * watching what's running. And a pad you can't enlarge discourages writing more
 * than three lines — yet capturing must cost nothing (invariant 4).
 *
 * So it becomes a surface you call up and put away: a button at the bottom, a
 * panel over the top, a width you drag. Nothing opens on its own (§7), and the
 * panel pushes nothing around since it floats.
 *
 * **The width is remembered, being open isn't.** A size is a preference you set
 * once; a panel open at launch would cover the work without being asked.
 */
export default function NotesDock({ projectId }: { projectId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(
    () => Number(localStorage.getItem("notes:width")) || 360
  );
  const drag = useRef<{ x: number; from: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", esc, true);
    return () => document.removeEventListener("keydown", esc, true);
  }, [open]);

  // Tracking lives on the window for the duration of the gesture: on the handle
  // alone, a quick movement leaves its five pixels and the drag comes loose.
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current) return;
      // You drag left to widen: the panel is stuck to the right.
      const next = drag.current.from + (drag.current.x - e.clientX);
      setWidth(Math.min(MAX, Math.max(MIN, next)));
    };
    const up = () => {
      if (!drag.current) return;
      drag.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      // The disk follows the gesture, it doesn't lead it.
      setWidth((w) => {
        localStorage.setItem("notes:width", String(w));
        return w;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  return (
    <>
      <button
        {...cn("trigger", { on: open })}
        onClick={() => setOpen((v) => !v)}
        title={t("notes.trigger")}
      >
        <NotebookPen size={12} strokeWidth={1.75} />
        {t("notes.title")}
      </button>

      {open &&
        createPortal(
          <aside {...cn("Dock")} style={{ width }}>
            {/* The handle is on the left edge because it's the only free one: the
                other three touch the window. */}
            <div
              {...cn("grip")}
              role="separator"
              aria-orientation="vertical"
              onPointerDown={(e) => {
                e.preventDefault();
                drag.current = { x: e.clientX, from: width };
                document.body.style.cursor = "col-resize";
                document.body.style.userSelect = "none";
              }}
            />
            <div {...cn("head")}>
              <NotebookPen size={12} strokeWidth={1.75} />
              {t("notes.title")}
              <button
                {...cn(":icon", "close")}
                onClick={() => setOpen(false)}
                aria-label={t("common.close")}
              >
                <X size={13} strokeWidth={1.75} />
              </button>
            </div>
            <div {...cn("body")}>
              <Notes projectId={projectId} />
            </div>
          </aside>,
          document.body
        )}
    </>
  );
}
