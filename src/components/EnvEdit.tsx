import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Eye, EyeOff, FileWarning, Plus, RotateCw, Trash2 } from "lucide-react";
import getClassName from "../lib/classname";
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
 * Les variables d'environnement d'un **dossier**.
 *
 * Pas d'un service : trois services peuvent partager un `dir`, donc un seul
 * `.env`. Le clic droit sur un service reste l'entrée — c'est là qu'on y pense
 * — mais ce qu'il ouvre est identifié par le dossier.
 *
 * En lignes plutôt qu'en texte : c'est ce qui remplace vraiment `nano`.
 * Ajouter, renommer, supprimer sans risquer la faute de frappe dans une ligne
 * qu'on ne relit pas. Le texte brut reste à un clic, parce qu'un fichier qu'on
 * ne sait pas découper serait sinon **inéditable** — pire que l'éditeur qu'on
 * remplace.
 */
export default function EnvEdit({
  projectId,
  dir,
  onClose,
  restartable,
  onRestart,
}: {
  projectId: string;
  /** Relatif à la racine du projet. Vide = la racine. */
  dir: string;
  onClose: () => void;
  /** Ce qui tourne depuis ce dossier, et ne verra rien tant qu'on ne relance pas. */
  restartable: { id: string; name: string }[];
  onRestart: (id: string) => void;
}) {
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
      title="Environment"
      subtitle={dir ? `${dir.replace(/[\\/]+$/, "")}/` : "project root"}
      onClose={onClose}
      wide
    >
      <div {...cn("EnvEdit")}>
        {error && <p {...cn("error")}>{error}</p>}

        {files?.length === 0 && (
          <p {...cn("hint")}>No env variable file found.</p>
        )}

        {files && files.length > 0 && (
          <>
            {/* Ce qu'on a trouvé, jamais ce qu'on aurait supposé. */}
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

            {/* La seule erreur de cette page qui coûte de l'argent. Elle se
                dit en jaune : rien n'est cassé, mais ça demande une décision. */}
            {file?.tracked && (
              <p {...cn("tracked")}>
                <FileWarning size={13} strokeWidth={1.75} />
                <span>
                  <b>{file.name}</b> is tracked by git.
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
                      // Masquée par défaut : cet écran finit dans des captures
                      // et dans l'aperçu. Une clé en clair en permanence finit
                      // par en sortir.
                      type={shown.has(r.key) ? "text" : "password"}
                      onChange={(e) => edit(i, { value: e.target.value })}
                    />
                    <button
                      {...cn(":icon")}
                      title={shown.has(r.key) ? "Hide" : "Reveal"}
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
                      title="Remove"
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
                  Add variable
                </button>
              </div>
            )}

            {/* Un `.env` modifié sous un serveur déjà démarré ne fait rien.
                Tout le monde s'y fait prendre, et on est le seul à savoir
                qu'il tourne. */}
            {saved && restartable.length > 0 && (
              <p {...cn("restart")}>
                <span>
                  {restartable.map((s) => s.name).join(", ")} won't pick this up
                  until restarted.
                </span>
                {restartable.map((s) => (
                  <button
                    key={s.id}
                    {...cn(":btn", ":sm")}
                    onClick={() => onRestart(s.id)}
                  >
                    <RotateCw size={12} strokeWidth={2} />
                    Restart {s.name}
                  </button>
                ))}
              </p>
            )}

            <div {...cn("actions")}>
              <button
                {...cn(":btn", ":sm", ":ghost")}
                onClick={() => {
                  // On garde ce qui est à l'écran en passant d'une vue à
                  // l'autre : basculer ne doit jamais perdre une saisie.
                  if (!raw) setText(serialise(text, rows));
                  else setRows(parse(text));
                  setRaw((v) => !v);
                }}
              >
                {raw ? "By variable" : "Raw text"}
              </button>
              <span {...cn("spacer")} />
              {saved && !dirty && <span {...cn("ok")}>saved</span>}
              <button {...cn(":btn")} disabled={!dirty} onClick={() => void save()}>
                Save
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
