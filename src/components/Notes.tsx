import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { NotebookPen } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./Notes.module.scss";

const cn = getClassName(styles);

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

/**
 * Scratch notes — capturing costs nothing.
 * No form, no required field, no imposed structure. You write anything, it
 * saves itself into `<project>/.better-vibes/notes.md`.
 */
export default function Notes({ projectId }: { projectId: string }) {
  const t = useT();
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
        {t("notes.title")}
        <span {...cn("state", { state })}>
          {state === "dirty" && "…"}
          {state === "saving" && t("notes.saving")}
          {state === "saved" && t("notes.saved")}
          {state === "error" && t("notes.failed")}
        </span>
      </div>

      <textarea
        {...cn("area")}
        value={text}
        spellCheck={false}
        placeholder={t("notes.placeholder")}
        onChange={(e) => change(e.target.value)}
      />

      {error && <div {...cn("error")}>{error}</div>}
    </div>
  );
}
