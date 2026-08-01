import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { NotebookPen } from "lucide-react";
import getClassName from "../lib/classname";
import styles from "./Notes.module.scss";

const cn = getClassName(styles);

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

/**
 * Bloc-notes en vrac — la capture ne coûte rien.
 * Aucun formulaire, aucun champ obligatoire, aucune structure imposée. On écrit
 * n'importe quoi, ça s'enregistre tout seul dans `<projet>/.better-vibes/notes.md`.
 */
export default function Notes({ projectId }: { projectId: string }) {
  const [text, setText] = useState("");
  const [state, setState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const loaded = useRef(false);

  useEffect(() => {
    loaded.current = false;
    invoke<string>("read_notes", { id: projectId })
      .then((s) => {
        setText(s);
        loaded.current = true;
      })
      .catch((e) => {
        setError(String(e));
        setState("error");
      });
    return () => window.clearTimeout(timer.current);
  }, [projectId]);

  const change = (value: string) => {
    setText(value);
    if (!loaded.current) return;
    setState("dirty");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setState("saving");
      invoke("write_notes", { id: projectId, content: value })
        .then(() => {
          setState("saved");
          setError(null);
        })
        .catch((e) => {
          setError(String(e));
          setState("error");
        });
    }, 600);
  };

  return (
    <div {...cn(":panel", "Notes")}>
      <div {...cn(":panel-title")}>
        <NotebookPen size={12} strokeWidth={1.75} />
        Notes
        <span {...cn("state", { state })}>
          {state === "dirty" && "…"}
          {state === "saving" && "enregistrement"}
          {state === "saved" && "enregistré"}
          {state === "error" && "échec"}
        </span>
      </div>

      <textarea
        {...cn("area")}
        value={text}
        spellCheck={false}
        placeholder={"Jette tes idées ici.\nUne ligne mal écrite suffit."}
        onChange={(e) => change(e.target.value)}
      />

      {error && <div {...cn("error")}>{error}</div>}
    </div>
  );
}
