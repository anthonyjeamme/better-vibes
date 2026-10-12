import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  FilePlus2,
  FileText,
  FolderOpen,
  MessageSquarePlus,
  ListOrdered,
  NotebookPen,
  RotateCcw,
  Trash2,
} from "lucide-react";
import ContextMenu from "./ContextMenu";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import logo from "../assets/logo.svg";
import styles from "./SessionPicker.module.scss";

const cn = getClassName(styles);


export interface PastSession {
  id: string;
  started: string;
  title: string;
  preview: string;
  size: number;
  /** `cli` = opened in the terminal, `sdk` = opened from better-vibes. */
  origin: string;
  /**
   * `conversation`, `work`, or empty when the thread doesn't come from us.
   *
   * A `work` thread — task resolution, a session, titling — has no
   * interlocutor: we don't offer it for resuming.
   */
  kind: string;
  /** Le dossier d'où elle a été lancée, relatif à la racine. Vide = la racine. */
  dir: string;
}

/** Un document de `docs/`, tel que le disque le rend. */
interface Listed {
  path: string;
  name: string;
  stamp: number;
  size: number;
}

/**
 * The thread's weight.
 *
 * It's the marker that tells a big work session from a two-message exchange —
 * and the one you use yourself to recognise them in `claude --resume`.
 */
function weight(bytes: number) {
  if (bytes > 1_000_000) return `${Math.round(bytes / 1_000_000)} Mo`;
  if (bytes > 1000) return `${Math.round(bytes / 1000)} Ko`;
  return `${bytes} o`;
}

/** “3 h ago”, rather than a date to decode. */
function ago(stamp: string) {
  const t = Number(stamp);
  if (!Number.isFinite(t)) return "";
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 2) return translate("time.justNow");
  if (min < 60) return translate("time.minutes", { n: min });
  const h = Math.round(min / 60);
  if (h < 24) return translate("time.hours", { n: h });
  const d = Math.round(h / 24);
  return d === 1 ? translate("time.yesterday") : translate("time.days", { n: d });
}

/** Le dossier d'un document, quand il en a un. C'est ce qui distingue deux
 *  `README.md`, et le nom seul ne le dirait pas. */
const folderOf = (path: string) => {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut);
};

/**
 * What a fresh tab shows, until you've chosen.
 *
 * **In the frame, not in a modal**: the tab already exists, it's simply
 * waiting to know what to open. Nothing is blocked while the list is read —
 * the other conversations carry on, and this one already offers to start over
 * before it has even finished looking.
 *
 * **Deux listes derrière un filtre**, depuis que le projet a des documents. Ce
 * sont les deux choses qu'un onglet peut porter et qui existaient déjà avant
 * lui — un fil qu'on reprend, un fichier qu'on rouvre — et elles se choisissent
 * au même endroit parce que le geste est le même : « ouvre-moi ce qui est déjà
 * là ». Les documents ne sont pas chargés tant qu'on ne les demande pas : un
 * onglet neuf sert d'abord à parler.
 */
export default function SessionPicker({
  projectId,
  onFresh,
  onNotes,
  onChain,
  onResume,
  onDoc,
}: {
  projectId: string;
  /** `dir` : lancer l'agent dans ce sous-dossier plutôt qu'à la racine. */
  onFresh: (dir?: string) => Promise<void> | void;
  /** This tab will carry the project's scratch pad, not an agent. */
  onNotes: () => void;
  /** Cet onglet enverra des tâches, à la suite. */
  onChain: () => void;
  onResume: (session: PastSession) => void;
  /** Cet onglet portera un fichier du dépôt, à ce chemin. */
  onDoc: (path: string, name: string) => void;
}) {
  const t = useT();
  const [past, setPast] = useState<PastSession[] | null>(null);
  const [all, setAll] = useState(false);
  const [docs, setDocs] = useState<Listed[] | null>(null);
  const [tab, setTab] = useState<"threads" | "docs">("threads");
  /** Le titre en train de s'écrire, `null` quand on ne crée rien. */
  const [naming, setNaming] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Le sous-dossier en train de s'écrire, `null` quand on n'en choisit pas. */
  const [folder, setFolder] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);

  const freshIn = (dir: string) => {
    setRefused(null);
    void Promise.resolve(onFresh(dir.trim())).catch((e) => setRefused(String(e)));
  };

  useEffect(() => {
    void invoke<PastSession[]>("sessions_list", { projectId })
      .then(setPast)
      .catch(() => setPast([]));
  }, [projectId]);

  useEffect(() => {
    if (tab !== "docs") return;
    void invoke<Listed[]>("document_list", { projectId })
      .then(setDocs)
      .catch(() => setDocs([]));
  }, [tab, projectId]);

  /**
   * Deleting a session, for good.
   *
   * We remove the row straight away rather than re-read the list: it's slow to
   * build, and the effect must be immediate. If the deletion fails, the row
   * comes back on the next display — the disk stays the truth.
   */
  const remove = (id: string) => {
    setPast((l) => (l ?? []).filter((s) => s.id !== id));
    void invoke("session_delete", { projectId, sessionId: id }).catch(() => {});
  };

  /**
   * Créer, puis ouvrir — jamais créer seulement.
   *
   * Un fichier qui apparaît dans une liste sans qu'on y soit emmené est un
   * fichier qu'on va rouvrir à la main dans la seconde. Le titre est le seul
   * mot qu'on demande, et il sert deux fois : le nom du fichier, et le titre
   * en tête du document.
   */
  const create = () => {
    const title = (naming ?? "").trim();
    if (!title) return;
    setFailed(null);
    void invoke<{ path: string; name: string }>("document_create", {
      projectId,
      title,
    })
      .then((d) => {
        setNaming(null);
        onDoc(d.path, title);
      })
      .catch((e) => setFailed(String(e)));
  };

  // What we show, and what we hold back. An execution thread stays reachable —
  // it sometimes holds the trace you're after — but it doesn't impose itself.
  const work = (past ?? []).filter((s) => s.kind === "work");
  const shown = all ? (past ?? []) : (past ?? []).filter((s) => s.kind !== "work");
  // Les sous-dossiers où l'on a déjà parlé : on y retourne plus souvent qu'on
  // n'en découvre un nouveau, donc ils s'offrent d'un clic.
  const known = [...new Set((past ?? []).map((s) => s.dir).filter(Boolean))].sort();

  return (
    <div {...cn("SessionPicker")}>
      <div {...cn("choices")}>
        <button {...cn("fresh")} onClick={() => void onFresh()}>
          <MessageSquarePlus size={15} strokeWidth={1.75} />
          {t("conversation.fresh")}
        </button>

        {/* Notes aren't a conversation, but they open in the same place: a tab
            is a place of work, not necessarily a thread. They then inherit
            everything tabs already know how to do — reorder, split, keep their
            place across a restart. */}
        <button {...cn("fresh", "notes")} onClick={onNotes}>
          <NotebookPen size={15} strokeWidth={1.75} />
          {t("conversation.notes")}
        </button>

        {/* Entre les deux par le poids : ce n'est pas un dialogue, et ce n'est
            pas un fichier — on écrit des demandes, et elles partent. */}
        <button {...cn("fresh", "notes")} onClick={onChain}>
          <ListOrdered size={15} strokeWidth={1.75} />
          {t("conversation.chain")}
        </button>
      </div>

      {/* Un fil neuf ailleurs qu'à la racine. Sous les trois choix et en plus
          petit : c'est une variante de « Nouvelle conversation », pas un
          quatrième genre d'onglet. */}
      <div {...cn("folders")}>
        {known.map((d) => (
          <button key={d} {...cn("tag", "folder")} onClick={() => freshIn(d)}>
            <FolderOpen size={11} strokeWidth={1.75} />
            {d}/
          </button>
        ))}
        {folder === null ? (
          <button {...cn("more")} onClick={() => setFolder("")}>
            {t("conversation.freshIn")}
          </button>
        ) : (
          <div {...cn("naming")}>
            <FolderOpen size={13} strokeWidth={1.75} />
            <input
              {...cn("namingBox")}
              autoFocus
              value={folder}
              placeholder={t("conversation.folder")}
              onChange={(e) => setFolder(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setFolder(null);
                else if (e.key === "Enter" && folder.trim()) freshIn(folder);
              }}
            />
            <button
              {...cn(":btn", ":sm")}
              disabled={!folder.trim()}
              onClick={() => freshIn(folder)}
            >
              {t("conversation.open")}
            </button>
          </div>
        )}
        {refused && <p {...cn("failed")}>{refused}</p>}
      </div>

      {/* Le filtre remplace le titre de section : il dit ce qu'on regarde, donc
          un intitulé au-dessus l'aurait dit deux fois. */}
      <div {...cn("filter")}>
        <button
          {...cn("pick", { on: tab === "threads" })}
          onClick={() => setTab("threads")}
        >
          <RotateCcw size={12} strokeWidth={1.75} />
          {t("conversation.resume")}
        </button>
        <button
          {...cn("pick", { on: tab === "docs" })}
          onClick={() => setTab("docs")}
        >
          <FileText size={12} strokeWidth={1.75} />
          {t("document.tab")}
        </button>
      </div>

      {tab === "threads" && (
        <>
          {past === null && <p {...cn("hint")}>{t("usage.reading")}</p>}

          {past !== null && shown.length === 0 && (
            <p {...cn("hint")}>{t("session.noEarlier")}</p>
          )}

          {shown.length > 0 && (
            <div {...cn("list")}>
              {shown.map((s) => (
                <ContextMenu
                  key={s.id}
                  options={[
                    {
                      label: t("session.delete"),
                      icon: <Trash2 size={12} strokeWidth={1.75} />,
                      danger: true,
                      onSelect: () => remove(s.id),
                    },
                  ]}
                >
                  {/* **Les nôtres portent la marque, les autres s'effacent.**
                      `kind` n'est rempli que pour une session que better-vibes a
                      ouverte : c'est `sessions.json` qui le dit, pas une
                      déduction sur le contenu. Le terminal ou un autre outil
                      restent là — on vient parfois y chercher quelque chose —
                      mais ils ne se lisent pas au même niveau. */}
                  <button
                    {...cn("item", { foreign: !s.kind })}
                    onClick={() => onResume(s)}
                  >
                    <span {...cn("head")}>
                      {s.kind && <img {...cn("mark")} src={logo} alt="" />}
                      <span {...cn("name")}>{s.title || s.preview}</span>
                    </span>
                    {s.title && s.preview && (
                      <span {...cn("preview")}>{s.preview}</span>
                    )}
                    <span {...cn("meta")}>
                      {ago(s.started)} · {weight(s.size)}
                      {/* `claude --resume` only shows terminal sessions: without
                          this marker the two lists look like they contradict
                          each other. */}
                      {s.origin === "cli" && (
                        <span {...cn("tag")}>{t("usage.kindTerminal")}</span>
                      )}
                      {s.kind === "work" && (
                        <span {...cn("tag")}>{t("usage.kindWork")}</span>
                      )}
                      {/* Elle se rouvrira là-bas, pas à la racine : autant
                          le savoir avant de cliquer. */}
                      {s.dir && <span {...cn("tag")}>{s.dir}/</span>}
                    </span>
                  </button>
                </ContextMenu>
              ))}
            </div>
          )}

          {work.length > 0 && (
            <button {...cn("more")} onClick={() => setAll((v) => !v)}>
              {all
                ? t("session.hideWork")
                : t("session.showWork", { count: work.length })}
            </button>
          )}
        </>
      )}

      {tab === "docs" && (
        <>
          {naming === null ? (
            <button {...cn("make")} onClick={() => setNaming("")}>
              <FilePlus2 size={13} strokeWidth={1.75} />
              {t("document.fresh")}
            </button>
          ) : (
            <div {...cn("naming")}>
              <FilePlus2 size={13} strokeWidth={1.75} />
              <input
                {...cn("namingBox")}
                autoFocus
                value={naming}
                placeholder={t("document.name")}
                onChange={(e) => setNaming(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setNaming(null);
                  else if (e.key === "Enter") create();
                }}
              />
              <button
                {...cn(":btn", ":sm")}
                disabled={!naming.trim()}
                onClick={create}
              >
                {t("document.make")}
              </button>
            </div>
          )}

          {failed && <p {...cn("failed")}>{failed}</p>}

          {docs === null && <p {...cn("hint")}>{t("usage.reading")}</p>}

          {docs !== null && docs.length === 0 && (
            <p {...cn("hint")}>{t("document.none")}</p>
          )}

          {docs !== null && docs.length > 0 && (
            <div {...cn("list")}>
              {docs.map((d) => (
                <button
                  key={d.path}
                  {...cn("item")}
                  onClick={() => onDoc(d.path, d.name)}
                >
                  <span {...cn("name")}>{d.name}</span>
                  <span {...cn("meta")}>
                    {ago(String(d.stamp))} · {weight(d.size)}
                    {/* Le dossier plutôt que le chemin entier : `docs/` est
                        commun à tous, le répéter n'apprend rien. */}
                    {folderOf(d.path) !== "docs" && (
                      <span {...cn("tag")}>{folderOf(d.path)}</span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
