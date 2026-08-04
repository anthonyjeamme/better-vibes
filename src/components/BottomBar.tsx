import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, MessageCircleQuestion, ScrollText } from "lucide-react";
import getClassName from "../lib/classname";
import { stripAnsi } from "../lib/ansi";
import { useT } from "../i18n";
import { bottom, useBottom } from "../store/bottom";
import Ansi from "./Ansi";
import AskPanel from "./AskPanel";
import TabStrip from "./TabStrip";
import styles from "./BottomBar.module.scss";

const cn = getClassName(styles);

/** How often we re-read a running service's output while the bar is open. */
const TICK = 1000;

/**
 * The bar at the bottom, and for now the one thing it holds: what services are
 * saying.
 *
 * Two faults were fixed by moving the output here, and only one of them was
 * about space:
 *
 *   - **width.** In the side panel a log wrapped every thirty characters. A
 *     build log is not prose; a line that folds four times isn't shortened, it
 *     is destroyed;
 *   - **it was frozen.** The output was read once, when you clicked. A service
 *     that was still writing kept writing into a screen that had stopped
 *     listening, and nothing said so. Here it follows, while it is visible and
 *     not a second longer.
 *
 * **Only the tab on screen is read.** The others cost nothing while they wait,
 * and switching re-reads at once — a log has no history to preserve on our
 * side, the supervisor holds it all.
 *
 * It stays in flow rather than floating over the work: a panel that covers what
 * you were reading is a panel you close before you can act on what it told you.
 */
export default function BottomBar({ projectId }: { projectId: string }) {
  const t = useT();
  const { open, tabs, active, height } = useBottom();
  const [lines, setLines] = useState<string[]>([]);
  const [asking, setAsking] = useState(false);
  const body = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  const shown = tabs.find((x) => x.id === active) ?? null;
  const serviceId = shown?.id ?? null;

  // Read now, then follow. The interval dies with the bar and with the tab: a
  // closed panel that keeps polling is a cost nobody can see.
  useEffect(() => {
    if (!open || !serviceId) return;
    let alive = true;
    // A new tab starts at the end of its log — that's where a log is read.
    stick.current = true;
    setLines([]);
    const read = () =>
      void invoke<string[]>("service_logs", { projectId, serviceId })
        .then((l) => alive && setLines(l))
        .catch(() => {});
    read();
    const id = window.setInterval(read, TICK);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [open, projectId, serviceId]);

  // It follows the end — until you scroll up, which is the one gesture that
  // means “I'm reading something else”.
  useEffect(() => {
    const el = body.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const onScroll = () => {
    const el = body.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  /** Dragging the top edge. The height is the bar's, so it belongs to the bar. */
  const drag = useRef(false);
  const onDown = useCallback((e: React.PointerEvent) => {
    drag.current = true;
    e.preventDefault();
  }, []);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current) return;
      // Measured from the bottom of the window: that's the bar's height, not
      // the cursor's position, so it stays right whatever the window does.
      bottom.resize(Math.min(700, Math.max(120, window.innerHeight - e.clientY)));
    };
    const up = () => {
      drag.current = false;
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  if (!open || !shown) return null;

  return (
    <div {...cn("BottomBar")} style={{ height }}>
      <div
        {...cn("grip")}
        onPointerDown={(e) => {
          document.body.style.userSelect = "none";
          onDown(e);
        }}
      />

      {/* The same row as the browser's and the conversations': drag to
          reorder, middle click to close, cross on hover. No renaming — a tab
          here *is* a service, and its name is the service's. */}
      <TabStrip
        items={tabs.map((x) => ({
          id: x.id,
          label: x.name,
          lead: <ScrollText size={11} strokeWidth={1.75} />,
        }))}
        active={active}
        onSelect={bottom.select}
        onClose={bottom.closeTab}
        onReorder={bottom.move}
        className={cn("tabs").className}
      >
        <button
          {...cn(":icon", "action", asking ? "active" : undefined)}
          title={t("services.askOutput")}
          disabled={lines.length === 0}
          onClick={() => setAsking((v) => !v)}
        >
          <MessageCircleQuestion size={13} strokeWidth={1.75} />
        </button>
        <button
          {...cn(":icon", "action")}
          title={t("bottom.close")}
          onClick={bottom.close}
        >
          <ChevronDown size={14} strokeWidth={1.75} />
        </button>
      </TabStrip>

      <pre {...cn("body")} ref={body} onScroll={onScroll}>
        {lines.length ? (
          <Ansi lines={lines} projectId={projectId} />
        ) : (
          t("services.noOutput")
        )}
      </pre>

      {/* The question is asked where the output is, and takes the last lines
          with it — nobody should have to re-explain what they are looking at. */}
      {asking && lines.length > 0 && (
        <div {...cn("ask")}>
          <AskPanel
            projectId={projectId}
            what={`output of ${shown.name}`}
            // Nettoyé : ce qui va à l'agent n'a pas de couleur à lire, et il
            // paierait les échappements en contexte pour du bruit. Ce que
            // l'écran garde et ce qu'on transmet ne sont pas la même chose.
            context={lines.slice(-200).map(stripAnsi).join("\n")}
            placeholder={t("git.whyHint")}
          />
        </div>
      )}
    </div>
  );
}
