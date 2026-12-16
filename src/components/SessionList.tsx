import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, MessageSquare } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import type { Entry } from "../store/agentStream";
import Stream from "./Stream";
import { providerName } from "../lib/providers";
import styles from "./Consumption.module.scss";

const cn = getClassName(styles);

interface PastSession {
  id: string;
  /** `claude` ou `codex`. */
  provider: string;
  started: string;
  title: string;
  preview: string;
  size: number;
  /** `cli` (terminal) or `sdk` (us). Empty when we don't know. */
  origin: string;
  /** `conversation`, `work`, or empty for anything not opened by us. */
  kind: string;
}

/** What a thread cost, when we know it. */
export interface Cost {
  /** `null` : jetons comptés, prix inconnu (un forfait, Codex). */
  cost: number | null;
  messages: number;
}

/**
 * How to name a thread, given we don't always know.
 *
 * `kind` is only set for threads **we opened**: the registry knows nothing
 * about the terminal's. So there are two different unknowns, and they must not
 * be confused — "I don't know" is not "conversation".
 *
 * The code is also the CSS modifier: one word carries the styling and picks
 * the wording, so a new kind can't be styled and left untranslated.
 */
const KINDS: Record<string, string> = {
  conversation: "conversation",
  work: "work",
};

function kindOf(s: PastSession): string {
  return KINDS[s.kind] ?? (s.origin === "cli" ? "terminal" : "unknown");
}

/** `work` is spelled `Work` in the catalogue — the one code that isn't a suffix. */
const KEY: Record<string, string> = {
  conversation: "Conversation",
  work: "Work",
  terminal: "Terminal",
  unknown: "Unknown",
};

const when = (ms: string) => {
  const at = Number(ms);
  if (!Number.isFinite(at) || at <= 0) return "";
  return new Date(at).toLocaleString(locale() === "fr" ? "fr-FR" : "en-US", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/** Same rule as the left column: `$1.20` in English, `1,20 $` in French. */
const money = (v: number | null) => {
  if (v === null) return "—";
  const n = v < 10 ? v.toFixed(2) : String(Math.round(v));
  return locale() === "fr" ? `${n.replace(".", ",")} $` : `$${n}`;
};

/**
 * The project's threads, and what they cost.
 *
 * **Read-only, and that's the point.** You come here to understand a spend,
 * not to pick the work back up — resuming already has its own gesture, in the
 * session picker. Opening a thread here starts no agent and loads no session:
 * we re-read a file.
 *
 * The cost comes from `usage_read`, the description from `sessions_list`. Two
 * reads joined on the identifier, rather than one command redoing the work of
 * both.
 */
export default function SessionList({
  projectId,
  costs,
}: {
  projectId: string;
  /** By session id. Absent = thread with no measured usage. */
  costs: Record<string, Cost>;
}) {
  const t = useT();
  const [list, setList] = useState<PastSession[] | null>(null);
  const [open, setOpen] = useState<PastSession | null>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);

  useEffect(() => {
    void invoke<PastSession[]>("sessions_list", { projectId })
      .then(setList)
      .catch(() => setList([]));
  }, [projectId]);

  // A transcript is read from the end — that's where what you're looking for
  // is. The reading window is bounded on the Rust side: a ninety-megabyte
  // thread is not loaded whole to be skimmed.
  useEffect(() => {
    if (!open) return;
    setEntries(null);
    void invoke<Entry[]>("session_tail", {
      projectId,
      sessionId: open.id,
      limit: 200,
    })
      .then(setEntries)
      .catch(() => setEntries([]));
  }, [open, projectId]);

  if (open) {
    return (
      <div {...cn("aside")}>
        <div {...cn("asideHead")}>
          <button {...cn(":icon")} onClick={() => setOpen(null)} title={t("usage.back")}>
            <ArrowLeft size={14} strokeWidth={1.75} />
          </button>
          <span {...cn("asideTitle")}>
            {open.title || open.preview || open.id.slice(0, 8)}
          </span>
        </div>
        <div {...cn("transcript")}>
          {entries === null && <p {...cn("hint")}>{t("usage.readingThread")}</p>}
          {entries?.length === 0 && (
            <p {...cn("hint")}>{t("usage.threadEmpty")}</p>
          )}
          {entries && entries.length > 0 && (
            <Stream entries={entries} projectId={projectId} />
          )}
        </div>
      </div>
    );
  }

  return (
    <div {...cn("aside")}>
      <div {...cn("asideHead")}>
        <MessageSquare size={12} strokeWidth={1.75} />
        <span {...cn("asideTitle")}>{t("usage.threads")}</span>
        {list && <span {...cn("count")}>{list.length}</span>}
      </div>

      {list === null && <p {...cn("hint")}>{t("usage.reading")}</p>}
      {list?.length === 0 && <p {...cn("hint")}>{t("usage.noThreads")}</p>}

      <div {...cn("sessions")}>
        {list?.map((s) => {
          const kind = kindOf(s);
          const c = costs[s.id];
          return (
            <button key={s.id} {...cn("session")} onClick={() => setOpen(s)}>
              <span {...cn("sessionTop")}>
                <span {...cn("kind", kind)} title={t(`usage.hint${KEY[kind]}`)}>
                  {t(`usage.kind${KEY[kind]}`)}
                </span>
                <span {...cn("date")}>{when(s.started)}</span>
                <span {...cn("provider")}>{providerName(s.provider)}</span>
                {c && <span {...cn("sessionCost")}>{money(c.cost)}</span>}
              </span>
              <span {...cn("sessionName")}>
                {s.title || s.preview || s.id.slice(0, 8)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
