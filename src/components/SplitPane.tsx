import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import getClassName from "../lib/classname";
import styles from "./SplitPane.module.scss";

const cn = getClassName(styles);

/**
 * Ce qui reste à gauche, quoi qu'il arrive.
 *
 * Assez pour lire une colonne de conversation — en dessous, on n'a plus une
 * disposition serrée, on a une fenêtre inutilisable.
 */
const KEEP = 320;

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
  side = "right",
}: {
  id: string;
  /** Two children: the first stretches, the second keeps its width. */
  children: [ReactNode, ReactNode];
  min?: number;
  max?: number;
  initial?: number;
  /**
   * De quel côté se tient le panneau à largeur fixe.
   *
   * **L'ordre des enfants ne change pas** — le premier s'étire, le second garde
   * sa largeur — seul le rendu s'inverse. C'était l'autre option : demander
   * l'ordre visuel à l'appelant. Elle aurait fait dépendre le sens de « le
   * premier enfant » d'une propriété écrite trois lignes plus haut, et un
   * appelant qui change de côté aurait dû se souvenir d'échanger aussi ses
   * enfants.
   */
  side?: "left" | "right";
}) {
  const key = `split:${id}`;
  /**
   * **Relue, mais jamais crue.**
   *
   * La valeur venait du stockage telle quelle : `clamp` n'était appliqué que
   * pendant le glissement. Une largeur écrite par une version précédente, par
   * un autre appelant ou par une fenêtre d'une autre taille passait donc sans
   * contrôle — et si elle sortait des bornes, le panneau devenait invisible et
   * sa poignée inatteignable. Il ne restait rien à viser pour revenir.
   *
   * Les bornes sont la vérité ; ce qui est écrit sur le disque n'est qu'un
   * souvenir.
   */
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(key));
    const v = Number.isFinite(saved) && saved > 0 ? saved : initial;
    return Math.min(max, Math.max(min, v));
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
      // We measure from the panel's own edge: that's its width, not the
      // cursor's position — the computation stays right whatever the window.
      setWidth(clamp(side === "left" ? e.clientX - r.left : r.right - e.clientX));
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
  }, [clamp, side]);

  useEffect(() => {
    localStorage.setItem(key, String(width));
  }, [key, width]);

  /**
   * Le panneau ne mange jamais toute la place.
   *
   * Une largeur juste dans une fenêtre large devient absurde dans une fenêtre
   * étroite : à quatre cents pixels de fenêtre, un panneau de six cents ne
   * laisse rien à côté et pousse le reste hors de l'écran. Personne ne l'avait
   * vu parce que la borne haute est fixe, et une borne fixe ne sait rien de la
   * fenêtre.
   *
   * On garde donc **toujours** de quoi lire à gauche. En dessous de ça, c'est
   * le panneau qui cède : il est le second, et ce qu'on regarde est à gauche.
   */
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const fit = () => {
      const room = el.getBoundingClientRect().width - KEEP;
      if (room <= 0) return;
      setWidth((w) => (w > room ? Math.max(min, room) : w));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [min]);

  const main = <div {...cn("main")}>{children[0]}</div>;

  const handle = (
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
  );

  const aside = (
    <div {...cn("aside")} style={{ width }}>
      {children[1]}
    </div>
  );

  return (
    <div {...cn("SplitPane")} ref={host}>
      {side === "left" ? (
        <>
          {aside}
          {handle}
          {main}
        </>
      ) : (
        <>
          {main}
          {handle}
          {aside}
        </>
      )}
    </div>
  );
}
