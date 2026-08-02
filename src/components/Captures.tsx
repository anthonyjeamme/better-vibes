import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { stamp } from "../lib/stamp";
import { Check, Inbox, Scissors, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import styles from "./Captures.module.scss";

const cn = getClassName(styles);

interface Capture {
  stamp: string;
  context: string;
  text: string;
}

interface Proposed {
  title: string;
  request: string;
}

/**
 * What was observed, waiting to be broken down.
 *
 * Captures were written but blind: the file grew without the app ever showing
 * them again. A capture is only worth something if it can become work.
 */
export default function Captures({
  projectId,
  onCreated,
}: {
  projectId: string;
  onCreated: () => void;
}) {
  const t = useT();
  const [list, setList] = useState<Capture[]>([]);
  const [working, setWorking] = useState<string | null>(null);
  const [proposals, setProposals] = useState<Proposed[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const reload = useCallback(async () => {
    try {
      setList(await invoke<Capture[]>("captures_list", { projectId }));
    } catch (e) {
      setError(String(e));
    }
  }, [projectId]);

  useEffect(() => {
    void reload();
    const t = window.setInterval(reload, 4000);
    return () => window.clearInterval(t);
  }, [reload]);

  const decompose = async (c: Capture) => {
    setWorking(c.stamp);
    setError(null);
    setOpen(false);
    try {
      const found = await invoke<Proposed[]>("tasks_decompose", {
        projectId,
        text: c.text,
      });
      setProposals(found);
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(null);
    }
  };

  return (
    <div {...cn(":panel", "Captures")}>
      <div {...cn(":panel-title")}>
        {t("captures.title")}
        {list.length > 0 && <span {...cn("count")}>{list.length}</span>}
      </div>

      {error && (
        <div {...cn("error")}>
          <TriangleAlert size={13} strokeWidth={1.75} />
          <span>{error}</span>
        </div>
      )}

      {list.length === 0 && (
        <p {...cn("empty")}>{t("captures.none")}</p>
      )}

      {/* The result waits, it doesn't impose itself. */}
      {proposals && !open && (
        <button {...cn("pending")} onClick={() => setOpen(true)}>
          <Inbox size={13} strokeWidth={1.75} />
          {proposals.length > 0
            ? t("captures.pending", { count: proposals.length })
            : t("captures.nothing")}
        </button>
      )}

      {proposals && open && (
        <Modal
          title={t("captures.proposed")}
          subtitle={t("captures.proposedHint")}
          onClose={() => setOpen(false)}
        >
          <Decomposition
            items={proposals}
            onCancel={() => {
              setOpen(false);
              setProposals(null);
            }}
            onAccept={async (kept) => {
              setOpen(false);
              setProposals(null);
              for (const p of kept) {
                await invoke("task_create", {
                  projectId,
                  title: p.title,
                  request: p.request || p.title,
                  stamp: stamp(),
                  id: newId(),
                });
              }
              onCreated();
            }}
          />
        </Modal>
      )}

      <div {...cn("list")}>
        {list.slice(0, 8).map((c) => (
          <div key={c.stamp} {...cn("capture")}>
            <div {...cn("head")}>
              <span {...cn("stamp")}>{c.stamp}</span>
              <button
                {...cn(":icon")}
                title={t("captures.breakDown")}
                disabled={working !== null}
                onClick={() => void decompose(c)}
              >
                <Scissors size={13} strokeWidth={1.75} />
              </button>
            </div>
            {c.context && <span {...cn(":pill")}>{c.context}</span>}
            <p {...cn("text")}>{c.text}</p>
            {working === c.stamp && <span {...cn("hint")}>breaking down…</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Ids stay sortable and readable; we space them one second apart. */
let last = 0;
function newId(): string {
  const base = Number(
    new Date().toLocaleString("sv-SE").replace(/[-: ]/g, "").slice(0, 14)
  );
  last = Math.max(base, last + 1);
  return String(last);
}

function Decomposition({
  items,
  onAccept,
  onCancel,
}: {
  items: Proposed[];
  onAccept: (kept: Proposed[]) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [picked, setPicked] = useState<Set<number>>(
    () => new Set(items.map((_, i) => i))
  );

  if (items.length === 0) {
    return (
      <div {...cn("decomposition")}>
        <p {...cn("desc")}>
          L'agent n'a rien trouvé à découper dans cette capture — soit elle ne
          contient pas d'intention, soit tout y est rétracté.
        </p>
        <div {...cn("actions")}>
          <button {...cn(":btn", ":sm", ":ghost")} onClick={onCancel}>
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <div {...cn("decomposition")}>
      {items.map((p, i) => (
        <label key={i} {...cn("proposal")}>
          <input
            type="checkbox"
            checked={picked.has(i)}
            onChange={(e) =>
              setPicked((prev) => {
                const next = new Set(prev);
                if (e.target.checked) next.add(i);
                else next.delete(i);
                return next;
              })
            }
          />
          <span {...cn("body")}>
            <span {...cn("title")}>{p.title}</span>
            {p.request && p.request !== p.title && (
              <span {...cn("desc")}>{p.request}</span>
            )}
          </span>
        </label>
      ))}

      <div {...cn("actions")}>
        <button
          {...cn(":btn", ":sm", ":primary")}
          disabled={picked.size === 0}
          onClick={() => onAccept(items.filter((_, i) => picked.has(i)))}
        >
          <Check size={13} strokeWidth={2} />
          {t("captures.create", { count: picked.size })}
        </button>
        <button {...cn(":btn", ":sm", ":ghost")} onClick={onCancel}>
          {t("common.dismiss")}
        </button>
      </div>
    </div>
  );
}
