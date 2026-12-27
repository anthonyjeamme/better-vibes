import { useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FileText,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  MessageSquarePlus,
  ListOrdered,
  NotebookPen,
  RotateCcw,
  Search,
  Star,
  StarOff,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import ContextMenu, { type ContextMenuItem } from "./ContextMenu";
import getClassName from "../lib/classname";
import { translate, useT } from "../i18n";
import logo from "../assets/logo.svg";
import { providerName } from "../lib/providers";
import styles from "./SessionPicker.module.scss";

const cn = getClassName(styles);


export interface PastSession {
  id: string;
  /** `claude` ou `codex` : chez qui la session vit, donc chez qui la rouvrir. */
  provider: string;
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
  /** Mise en favori : elle passe en tête de liste. */
  star: boolean;
  /** Le groupe où on l'a rangée. Vide = aucun. */
  group: string;
}

/** Un passage trouvé dans le contenu d'un fil, par `sessions_search`. */
interface Hit {
  id: string;
  provider: string;
  snippet: string;
  who: string;
}

/** Ce qu'on tape : sans casse, comme côté Rust. */
const fold = (s: string) => s.toLocaleLowerCase();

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
  onProcess,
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
  /** Cet onglet lancera un process du projet, puis le montrera. */
  onProcess: () => void;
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
  const [query, setQuery] = useState("");
  /** Les passages trouvés dans le contenu, `null` tant qu'on cherche. */
  const [hits, setHits] = useState<Map<string, Hit> | null>(new Map());
  /** La session qu'on range dans un groupe neuf, et le nom en train de s'écrire. */
  const [grouping, setGrouping] = useState<{ id: string; name: string } | null>(null);
  /** Les groupes repliés. Le temps de l'onglet : c'est un coup d'œil, pas un réglage. */
  const [folded, setFolded] = useState<Set<string>>(new Set());

  const freshIn = (dir: string) => {
    setRefused(null);
    void Promise.resolve(onFresh(dir.trim())).catch((e) => setRefused(String(e)));
  };

  useEffect(() => {
    void invoke<PastSession[]>("sessions_list", { projectId })
      .then(setPast)
      .catch(() => setPast([]));
  }, [projectId]);

  /**
   * Le contenu se cherche côté Rust, et ça coûte : chaque fil est relu en
   * entier. On attend donc que la frappe se pose, et une réponse arrivée après
   * une autre frappe est jetée — elle répondrait à une question qu'on ne pose
   * plus.
   */
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits(new Map());
      return;
    }
    setHits(null);
    let live = true;
    const timer = setTimeout(() => {
      void invoke<Hit[]>("sessions_search", { projectId, query: q })
        .then((list) => live && setHits(new Map(list.map((h) => [h.id, h]))))
        .catch(() => live && setHits(new Map()));
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, projectId]);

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
   * Favori et groupe : la ligne change tout de suite, le disque suit. Même
   * règle que la suppression — s'il refuse, la prochaine lecture le dira.
   */
  const touch = (id: string, change: Partial<PastSession>) =>
    setPast((l) => (l ?? []).map((s) => (s.id === id ? { ...s, ...change } : s)));

  const star = (s: PastSession) => {
    touch(s.id, { star: !s.star });
    void invoke("session_star", { sessionId: s.id, star: !s.star }).catch(() => {});
  };

  const regroup = (id: string, group: string) => {
    touch(id, { group: group.trim() });
    void invoke("session_group", { sessionId: id, group: group.trim() }).catch(() => {});
  };

  const toggle = (group: string) =>
    setFolded((f) => {
      const next = new Set(f);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });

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
  // Un groupe n'existe que tant qu'une session le porte : la liste se lit sur
  // les sessions, il n'y en a pas d'autre.
  const groups = useMemo(
    () =>
      [...new Set((past ?? []).map((s) => s.group).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [past],
  );

  // **En recherche, une seule liste**, sans sections : on cherche un fil, pas
  // un rangement. Le titre, le premier message et le groupe se filtrent ici,
  // sur place ; le contenu vient de `sessions_search`.
  const searching = query.trim().length > 0;
  const found = searching
    ? shown.filter((s) => {
        const q = fold(query.trim());
        return (
          hits?.has(s.id) ||
          fold(`${s.title} ${s.preview} ${s.group}`).includes(q)
        );
      })
    : shown;

  const stars = shown.filter((s) => s.star);
  const sections = groups
    .map((g) => ({ name: g, items: shown.filter((s) => !s.star && s.group === g) }))
    .filter((g) => g.items.length > 0);
  const loose = shown.filter((s) => !s.star && !s.group);
  // Sans favori ni groupe, pas de titre : la liste est ce qu'elle était.
  const sorted = stars.length > 0 || sections.length > 0;

  const menu = (s: PastSession): ContextMenuItem[] => [
    {
      label: s.star ? t("session.unstar") : t("session.star"),
      icon: s.star ? (
        <StarOff size={12} strokeWidth={1.75} />
      ) : (
        <Star size={12} strokeWidth={1.75} />
      ),
      onSelect: () => star(s),
    },
    "separator",
    ...groups
      .filter((g) => g !== s.group)
      .map((g) => ({
        label: t("session.moveTo", { group: g }),
        icon: <FolderInput size={12} strokeWidth={1.75} />,
        onSelect: () => regroup(s.id, g),
      })),
    {
      label: t("session.newGroup"),
      icon: <FolderPlus size={12} strokeWidth={1.75} />,
      onSelect: () => setGrouping({ id: s.id, name: "" }),
    },
    ...(s.group
      ? [
          {
            label: t("session.ungroup", { group: s.group }),
            icon: <FolderMinus size={12} strokeWidth={1.75} />,
            onSelect: () => regroup(s.id, ""),
          },
        ]
      : []),
    "separator",
    {
      label: t("session.delete"),
      icon: <Trash2 size={12} strokeWidth={1.75} />,
      danger: true,
      onSelect: () => remove(s.id),
    },
  ];

  const row = (s: PastSession) => {
    const hit = searching ? hits?.get(s.id) : undefined;
    return (
      <div key={s.id} {...cn("row")}>
        <ContextMenu options={menu(s)}>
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
            {/* Trouvé dans le contenu : le passage remplace le premier
                message, c'est lui qui dit pourquoi ce fil est là. */}
            {hit ? (
              <span {...cn("preview", "snippet")}>
                <span {...cn("who")}>
                  {hit.who === "user" ? t("session.saidYou") : t("session.saidAgent")}
                </span>{" "}
                {hit.snippet}
              </span>
            ) : (
              s.title &&
              s.preview && <span {...cn("preview")}>{s.preview}</span>
            )}
            <span {...cn("meta")}>
              {ago(s.started)} · {weight(s.size)}
              {/* Chez qui elle vit : une session Codex se rouvre chez Codex. */}
              <span {...cn("tag", "provider")}>{providerName(s.provider)}</span>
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
              {/* Le groupe ne se lit que là où les sections ne le disent
                  pas déjà. */}
              {s.group && (searching || s.star) && (
                <span {...cn("tag")}>{s.group}</span>
              )}
            </span>
          </button>
        </ContextMenu>
        {/* À côté du bouton, pas dedans : un bouton dans un bouton n'est
            pas du HTML, et le clic rouvrirait le fil. */}
        <button
          {...cn("star", { on: s.star })}
          title={s.star ? t("session.unstar") : t("session.star")}
          onClick={() => star(s)}
        >
          <Star size={12} strokeWidth={1.75} />
        </button>
        {grouping?.id === s.id && (
          <div {...cn("naming", "grouping")}>
            <FolderPlus size={13} strokeWidth={1.75} />
            <input
              {...cn("namingBox")}
              autoFocus
              value={grouping.name}
              placeholder={t("session.groupName")}
              onChange={(e) => setGrouping({ id: s.id, name: e.target.value })}
              onBlur={() => setGrouping(null)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setGrouping(null);
                else if (e.key === "Enter" && grouping.name.trim()) {
                  regroup(s.id, grouping.name);
                  setGrouping(null);
                }
              }}
            />
          </div>
        )}
      </div>
    );
  };

  const section = (key: string, label: string, items: PastSession[], icon?: ReactNode) => {
    const closed = folded.has(key);
    return (
      <div key={key} {...cn("section")}>
        <button {...cn("sectionHead")} onClick={() => toggle(key)}>
          {closed ? (
            <ChevronRight size={11} strokeWidth={1.75} />
          ) : (
            <ChevronDown size={11} strokeWidth={1.75} />
          )}
          {icon}
          <span {...cn("sectionName")}>{label}</span>
          <span {...cn("count")}>{items.length}</span>
        </button>
        {!closed && <div {...cn("list")}>{items.map(row)}</div>}
      </div>
    );
  };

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

        <button {...cn("fresh", "notes")} onClick={onProcess}>
          <Workflow size={15} strokeWidth={1.75} />
          {t("conversation.process")}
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

          {past !== null && shown.length > 0 && (
            <div {...cn("search")}>
              <Search size={12} strokeWidth={1.75} />
              <input
                {...cn("namingBox")}
                value={query}
                placeholder={t("session.search")}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setQuery("")}
              />
              {searching && (
                <button
                  {...cn(":icon")}
                  title={t("session.clearSearch")}
                  onClick={() => setQuery("")}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              )}
            </div>
          )}

          {past !== null && shown.length === 0 && (
            <p {...cn("hint")}>{t("session.noEarlier")}</p>
          )}

          {searching && (
            <>
              {found.length > 0 && <div {...cn("list")}>{found.map(row)}</div>}
              {/* Le titre filtre tout de suite, le contenu arrive après : on
                  dit qu'on cherche encore, sinon « aucun résultat » mentirait
                  pendant une seconde. */}
              {hits === null && (
                <p {...cn("hint")}>{t("session.searching")}</p>
              )}
              {hits !== null && found.length === 0 && (
                <p {...cn("hint")}>{t("session.noMatch")}</p>
              )}
            </>
          )}

          {!searching && sorted && (
            <>
              {stars.length > 0 &&
                section("star", t("session.starred"), stars, (
                  <Star size={11} strokeWidth={1.75} />
                ))}
              {sections.map((g) => section(`group:${g.name}`, g.name, g.items))}
              {loose.length > 0 && section("rest", t("session.ungrouped"), loose)}
            </>
          )}

          {!searching && !sorted && shown.length > 0 && (
            <div {...cn("list")}>{shown.map(row)}</div>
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
