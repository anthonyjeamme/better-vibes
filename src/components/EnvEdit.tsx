import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Eye, EyeOff, FileWarning, Plus, RotateCw, Trash2 } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { parse, serialise, type Row } from "../lib/dotenv";
import Modal from "./Modal";
import styles from "./EnvEdit.module.scss";

const cn = getClassName(styles);

interface EnvFile {
  name: string;
  entries: number;
  tracked: boolean;
}

/**
 * A **folder's** environment variables.
 *
 * Not a service's: three services can share a `dir`, so a single `.env`.
 * Right-clicking a service stays the way in — that's where you think of it —
 * but what it opens is identified by the folder.
 *
 * In rows rather than as text: that's what really replaces `nano`. Add, rename,
 * delete without risking a typo in a line you don't re-read. The raw text stays
 * one click away, because a file we can't split would otherwise be
 * **uneditable** — worse than the editor we're replacing.
 */
export default function EnvEdit({
  projectId,
  dir,
  onClose,
  restartable,
  onRestart,
}: {
  projectId: string;
  /** Relative to the project root. Empty = the root. */
  dir: string;
  onClose: () => void;
  /** What runs from this folder, and will see nothing until restarted. */
  restartable: { id: string; name: string }[];
  onRestart: (id: string) => void;
}) {
  const t = useT();
  const [files, setFiles] = useState<EnvFile[] | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [raw, setRaw] = useState(false);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void invoke<EnvFile[]>("env_files", { projectId, dir })
      .then((f) => {
        setFiles(f);
        setPick((p) => p ?? f[0]?.name ?? null);
      })
      .catch((e) => setError(String(e)));
  }, [projectId, dir]);

  useEffect(() => {
    if (!pick) return;
    void invoke<string>("env_read", { projectId, dir, name: pick })
      .then((t) => {
        setText(t);
        setRows(parse(t));
        setDirty(false);
        setSaved(false);
      })
      .catch((e) => setError(String(e)));
  }, [pick, projectId, dir]);

  const file = files?.find((f) => f.name === pick);

  const edit = (i: number, patch: Partial<Row>) => {
    setRows((r) => r.map((row, n) => (n === i ? { ...row, ...patch } : row)));
    setDirty(true);
    setSaved(false);
  };

  const save = async () => {
    const next = raw ? text : serialise(text, rows);
    try {
      await invoke("env_write", { projectId, dir, name: pick, content: next });
      setText(next);
      if (!raw) setRows(parse(next));
      setDirty(false);
      setSaved(true);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  };

  const reveal = (key: string) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  return (
    <Modal
      title={t("env.title")}
      subtitle={dir ? `${dir.replace(/[\\/]+$/, "")}/` : t("env.projectRoot")}
      onClose={onClose}
      wide
    >
      <div {...cn("EnvEdit")}>
        {error && <p {...cn("error")}>{error}</p>}

        {files?.length === 0 && (
          <p {...cn("hint")}>{t("env.none")}</p>
        )}

        {files && files.length > 0 && (
          <>
            {/* What we found, never what we would have assumed. */}
            <div {...cn("files")}>
              {files.map((f) => (
                <button
                  key={f.name}
                  {...cn("file", { on: f.name === pick })}
                  onClick={() => setPick(f.name)}
                >
                  {f.name}
                  <span {...cn("count")}>{f.entries}</span>
                </button>
              ))}
            </div>

            {/* The only mistake on this page that costs money. It's said in
                yellow: nothing is broken, but it calls for a decision. */}
            {file?.tracked && (
              <p {...cn("tracked")}>
                <FileWarning size={13} strokeWidth={1.75} />
                <span>
                  {t("env.tracked", { name: file.name })}
                </span>
              </p>
            )}

            {raw ? (
              <textarea
                {...cn("raw")}
                value={text}
                spellCheck={false}
                onChange={(e) => {
                  setText(e.target.value);
                  setDirty(true);
                  setSaved(false);
                }}
              />
            ) : (
              <div {...cn("rows")}>
                {rows.map((r, i) => (
                  <div key={`${r.key}-${i}`} {...cn("row", { off: r.off })}>
                    <input
                      {...cn("key")}
                      value={r.key}
                      spellCheck={false}
                      onChange={(e) => edit(i, { key: e.target.value })}
                    />
                    <input
                      {...cn("value")}
                      value={r.value}
                      spellCheck={false}
                      // Hidden by default: this screen ends up in captures and in
                      // the preview. A key permanently in the clear eventually
                      // gets out.
                      type={shown.has(r.key) ? "text" : "password"}
                      onChange={(e) => edit(i, { value: e.target.value })}
                    />
                    <button
                      {...cn(":icon")}
                      title={t(shown.has(r.key) ? "env.hide" : "env.reveal")}
                      onClick={() => reveal(r.key)}
                    >
                      {shown.has(r.key) ? (
                        <EyeOff size={13} strokeWidth={1.75} />
                      ) : (
                        <Eye size={13} strokeWidth={1.75} />
                      )}
                    </button>
                    <button
                      {...cn(":icon", ":danger")}
                      title={t("common.remove")}
                      onClick={() => {
                        setRows((rs) => rs.filter((_, n) => n !== i));
                        setDirty(true);
                        setSaved(false);
                      }}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </button>
                  </div>
                ))}

                <button
                  {...cn(":btn", ":sm", ":ghost", "add")}
                  onClick={() => {
                    setRows((r) => [...r, { key: "", value: "", at: -1, off: false }]);
                    setDirty(true);
                  }}
                >
                  <Plus size={13} strokeWidth={2} />
                  {t("env.add")}
                </button>
              </div>
            )}

            {/* A `.env` changed under an already-started server does nothing.
                Everyone gets caught by it, and we're the only ones who know
                it's running. */}
            {saved && restartable.length > 0 && (
              <p {...cn("restart")}>
                <span>
                  {t("env.stale", { names: restartable.map((s) => s.name).join(", ") })}
                </span>
                {restartable.map((s) => (
                  <button
                    key={s.id}
                    {...cn(":btn", ":sm")}
                    onClick={() => onRestart(s.id)}
                  >
                    <RotateCw size={12} strokeWidth={2} />
                    {t("env.restart", { name: s.name })}
                  </button>
                ))}
              </p>
            )}

            <div {...cn("actions")}>
              <button
                {...cn(":btn", ":sm", ":ghost")}
                onClick={() => {
                  // We keep what's on screen when moving from one view to the
                  // other: switching must never lose an entry.
                  if (!raw) setText(serialise(text, rows));
                  else setRows(parse(text));
                  setRaw((v) => !v);
                }}
              >
                {t(raw ? "env.byVariable" : "env.raw")}
              </button>
              <span {...cn("spacer")} />
              {saved && !dirty && <span {...cn("ok")}>{t("common.saved")}</span>}
              <button {...cn(":btn")} disabled={!dirty} onClick={() => void save()}>
                {t("common.save")}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
