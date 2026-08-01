import { Columns3, PanelsTopLeft } from "lucide-react";
import getClassName from "../lib/classname";
import styles from "./ModeSwitch.module.scss";

const cn = getClassName(styles);

export type Mode = "board" | "conversations";

/**
 * Deux façons de travailler dans le même projet.
 *
 * L'atelier est la cible : des tâches, des preuves, des clôtures. Les colonnes
 * sont la façon dont on travaille **aujourd'hui** — plusieurs fils en
 * parallèle — et il n'y a aucune raison de s'en priver le temps que l'autre
 * mode devienne meilleur. Les deux partagent le même projet, les mêmes
 * services, le même git.
 */
export default function ModeSwitch({
  mode,
  onChange,
}: {
  mode: Mode;
  onChange: (m: Mode) => void;
}) {
  return (
    <div {...cn("ModeSwitch")}>
      <button
        {...cn("mode", { on: mode === "board" })}
        title="Workshop — tasks and approvals"
        onClick={() => onChange("board")}
      >
        <PanelsTopLeft size={13} strokeWidth={1.75} />
      </button>
      <button
        {...cn("mode", { on: mode === "conversations" })}
        title="Conversations — one column per topic"
        onClick={() => onChange("conversations")}
      >
        <Columns3 size={13} strokeWidth={1.75} />
      </button>
    </div>
  );
}
