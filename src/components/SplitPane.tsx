import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import getClassName from "../lib/classname";
import styles from "./SplitPane.module.scss";

const cn = getClassName(styles);

/**
 * Two areas, a handle between them.
 *
 * The width is **remembered per identifier**: a layout adjustment is made once,
 * not on every opening. It lives in local storage and not in the repository —
 * it's a screen preference, not work state (§6).
 */
export default function SplitPane({
  id,
  children,
  min = 220,
  max = 720,
  initial = 320,
}: {
  id: string;
  /** Two children: the first stretches, the second keeps its width. */
  children: [ReactNode, ReactNode];
  min?: number;
  max?: number;
  initial?: number;
}) {
  const key = `split:${id}`;
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(key));
    return Number.isFinite(saved) && saved > 0 ? saved : initial;
  });
  const dragging = useRef(false);
  const host = useRef<HTMLDivElement>(null);

  const clamp = useCallback(
    (v: number) => Math.min(max, Math.max(min, v)),
    [min, max]
  );

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!dragging.current || !host.current) return;
      const r = host.current.getBoundingClientRect();
      // We measure from the right edge: that's the panel's width, not the
      // cursor's position — the computation stays right whatever the window.
      setWidth(clamp(r.right - e.clientX));
    };
    const up = () => {
      if (!dragging.current) return;
      dragging.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, [clamp]);

  useEffect(() => {
    localStorage.setItem(key, String(width));
  }, [key, width]);

  return (
    <div {...cn("SplitPane")} ref={host}>
      <div {...cn("main")}>{children[0]}</div>

      <div
        {...cn("handle")}
        role="separator"
        aria-orientation="vertical"
        onPointerDown={(e) => {
          e.preventDefault();
          dragging.current = true;
          // The cursor and the selection are set on the document: otherwise they
          // jump the moment the pointer leaves the handle during the drag.
          document.body.style.cursor = "col-resize";
          document.body.style.userSelect = "none";
        }}
        // Double-click: back to the original width. An adjustment must always
        // know how to go back.
        onDoubleClick={() => setWidth(initial)}
      />

      <div {...cn("aside")} style={{ width }}>
        {children[1]}
      </div>
    </div>
  );
}
