import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { ArchiveRestore } from "lucide-react";
import Modal from "./Modal";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./ArchivedConversations.module.scss";

const cn = getClassName(styles);

interface Archived {
  id: string;
  title: string;
  archivedAt: string;
}

interface Hit {
  id: string;
  title: string;
  archived: boolean;
  snippet: string;
  at: number;
}

/**
 * **Les conversations rangées d'un projet**, et la recherche dans tout son
 * historique — onglets ouverts comme archives, déroulés entiers.
 *
 * Désarchiver remet la conversation en onglet, dans un cadre à elle
 * (`conversation_unarchive`) ; l'écran se recharge sur `conversations://changed`.
 */
export default function ArchivedConversations({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [list, setList] = useState<Archived[] | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = () =>
    void invoke<Archived[]>("conversations_archived", { projectId })
      .then((l) => setList([...l].sort((a, b) => b.archivedAt.localeCompare(a.archivedAt))))
      .catch((e) => setError(String(e)));
  useEffect(reload, [projectId]);

  // La recherche part un instant après la frappe : elle lit des fichiers.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits(null);
      return;
    }
    const timer = setTimeout(
      () =>
        void invoke<Hit[]>("conversations_search", { projectId, query: q })
          .then(setHits)
          .catch((e) => setError(String(e))),
      250
    );
    return () => clearTimeout(timer);
  }, [projectId, query]);

  const restore = async (id: string) => {
    try {
      await invoke("conversation_unarchive", { projectId, id });
      await emit("conversations://changed", { projectId });
      reload();
      setHits((h) => h?.map((x) => (x.id === id ? { ...x, archived: false } : x)) ?? null);
    } catch (e) {
      setError(String(e));
    }
  };

  const when = (iso: string) =>
    new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

  return (
    <Modal title={t("archive.title")} subtitle={t("archive.subtitle")} onClose={onClose}>
      <input
        {...cn("search")}
        autoFocus
        placeholder={t("archive.search")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {error && <p {...cn("error")}>{error}</p>}
      {hits ? (
        hits.length === 0 ? (
          <p {...cn("empty")}>{t("archive.noHit")}</p>
        ) : (
          <ul {...cn("list")}>
            {hits.map((h) => (
              <li key={h.id} {...cn("row")}>
                <div {...cn("text")}>
                  <span {...cn("title")}>
                    {h.title || t("archive.untitled")}
                    {h.archived && <span {...cn("badge")}>{t("archive.badge")}</span>}
                  </span>
                  {h.snippet && <span {...cn("snippet")}>… {h.snippet} …</span>}
                </div>
                {h.archived && (
                  <button {...cn("restore")} onClick={() => void restore(h.id)} title={t("archive.restore")}>
                    <ArchiveRestore size={14} strokeWidth={1.75} />
                    {t("archive.restore")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )
      ) : list === null ? null : list.length === 0 ? (
        <p {...cn("empty")}>{t("archive.none")}</p>
      ) : (
        <ul {...cn("list")}>
          {list.map((a) => (
            <li key={a.id} {...cn("row")}>
              <div {...cn("text")}>
                <span {...cn("title")}>{a.title || t("archive.untitled")}</span>
                <span {...cn("snippet")}>{t("archive.since", { date: when(a.archivedAt) })}</span>
              </div>
              <button {...cn("restore")} onClick={() => void restore(a.id)} title={t("archive.restore")}>
                <ArchiveRestore size={14} strokeWidth={1.75} />
                {t("archive.restore")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
