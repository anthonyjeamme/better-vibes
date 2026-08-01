import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NotebookPen, X } from "lucide-react";
import getClassName from "../lib/classname";
import Notes from "./Notes";
import styles from "./NotesDock.module.scss";

const cn = getClassName(styles);

const MIN = 240;
const MAX = 900;

/**
 * Le bloc-notes, tiré du côté plutôt qu'empilé dans la colonne.
 *
 * Il était coincé sous les services et le dépôt, à hauteur fixe, dans une
 * colonne qui n'était pas la sienne : on écrit des notes en pensant, pas en
 * surveillant ce qui tourne. Et un bloc qu'on ne peut pas agrandir décourage
 * d'écrire plus de trois lignes — or la capture ne doit rien coûter
 * (invariant 4).
 *
 * Il devient donc une surface qu'on appelle et qui se range : un bouton en bas,
 * un panneau par-dessus, une largeur qu'on tire. Rien ne s'ouvre tout seul (§7),
 * et le panneau ne repousse rien puisqu'il flotte.
 *
 * **La largeur se retient, l'ouverture non.** Une taille est une préférence
 * qu'on règle une fois ; un panneau ouvert au lancement recouvrirait le travail
 * sans qu'on l'ait demandé.
 */
export default function NotesDock({ projectId }: { projectId: string }) {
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

  // Le suivi vit sur la fenêtre le temps du geste : sur la poignée seule, un
  // mouvement rapide sort de ses cinq pixels et le tirage se décroche.
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current) return;
      // On tire vers la gauche pour élargir : le panneau est collé à droite.
      const next = drag.current.from + (drag.current.x - e.clientX);
      setWidth(Math.min(MAX, Math.max(MIN, next)));
    };
    const up = () => {
      if (!drag.current) return;
      drag.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      // Le disque suit le geste, il ne le précède pas.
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
        title="Notes en vrac du projet"
      >
        <NotebookPen size={12} strokeWidth={1.75} />
        Notes
      </button>

      {open &&
        createPortal(
          <aside {...cn("Dock")} style={{ width }}>
            {/* La poignée est sur le bord gauche parce que c'est le seul bord
                libre : les trois autres touchent la fenêtre. */}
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
              Notes
              <button
                {...cn(":icon", "close")}
                onClick={() => setOpen(false)}
                aria-label="Fermer"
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
