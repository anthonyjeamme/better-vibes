import { Columns3, PanelsTopLeft } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./ModeSwitch.module.scss";

const cn = getClassName(styles);

export type Mode = "board" | "conversations";

/**
 * Two ways of working in the same project.
 *
 * The workshop is the target: tasks, evidence, closures. Columns are how we
 * work **today** — several threads in parallel — and there is no reason to go
 * without them while the other mode gets better. Both share the same project,
 * the same services, the same git.
 */
export default function ModeSwitch({
  mode,
  onChange,
}: {
  mode: Mode;
  onChange: (m: Mode) => void;
}) {
  const t = useT();
  return (
    <div {...cn("ModeSwitch")}>
      <button
        {...cn("mode", { on: mode === "board" })}
        title={t("modes.board")}
        onClick={() => onChange("board")}
      >
        <PanelsTopLeft size={13} strokeWidth={1.75} />
      </button>
      <button
        {...cn("mode", { on: mode === "conversations" })}
        title={t("modes.conversations")}
        onClick={() => onChange("conversations")}
      >
        <Columns3 size={13} strokeWidth={1.75} />
      </button>
    </div>
  );
}
