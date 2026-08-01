import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import getClassName from "../lib/classname";
import styles from "./SplitPane.module.scss";

const cn = getClassName(styles);

/**
 * Deux zones, une poignée entre les deux.
 *
 * La largeur est **mémorisée par identifiant** : un réglage de mise en page se
 * fait une fois, pas à chaque ouverture. Elle vit dans le stockage local et non
 * dans le dépôt — c'est une préférence d'écran, pas de l'état de travail (§6).
 */
export default function SplitPane({
  id,
  children,
  min = 220,
  max = 720,
  initial = 320,
}: {
  id: string;
  /** Deux enfants : le premier s'étire, le second garde sa largeur. */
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
      // On mesure depuis le bord droit : c'est la largeur du panneau, pas la
      // position du curseur — le calcul reste juste quelle que soit la fenêtre.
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
          // Le curseur et la sélection sont posés sur le document : sinon ils
          // sautent dès que le pointeur quitte la poignée pendant le glissement.
          document.body.style.cursor = "col-resize";
          document.body.style.userSelect = "none";
        }}
        // Double-clic : retour à la largeur d'origine. Un réglage doit toujours
        // savoir revenir en arrière.
        onDoubleClick={() => setWidth(initial)}
      />

      <div {...cn("aside")} style={{ width }}>
        {children[1]}
      </div>
    </div>
  );
}
