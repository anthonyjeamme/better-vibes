import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, MessageSquare } from "lucide-react";
import getClassName from "../lib/classname";
import type { Entry } from "../store/acpStream";
import Stream from "./Stream";
import styles from "./Consumption.module.scss";

const cn = getClassName(styles);

interface PastSession {
  id: string;
  started: string;
  title: string;
  preview: string;
  size: number;
  /** `cli` (terminal) ou `sdk` (nous). Vide si on ne sait pas. */
  origin: string;
  /** `conversation`, `work`, ou vide pour ce qui ne vient pas de nous. */
  kind: string;
}

/** Le coût d'un fil, si on le connaît. */
export interface Cost {
  cost: number;
  messages: number;
}

/**
 * Comment nommer un fil, sachant qu'on ne sait pas toujours.
 *
 * `kind` n'est renseigné que pour les fils **que nous avons ouverts** : le
 * registre ne connaît pas ceux du terminal. Deux inconnues différentes, donc,
 * et il ne faut pas les confondre — « je ne sais pas » n'est pas « conversation ».
 */
const KINDS: Record<string, [label: string, hint: string]> = {
  conversation: ["conversation", "un échange — quelqu'un était en face"],
  work: ["exécution", "résolution de tâche, séance, question sur un log"],
};

function kindOf(s: PastSession): [string, string] {
  const known = KINDS[s.kind];
  if (known) return known;
  return s.origin === "cli"
    ? ["terminal", "tenu en ligne de commande, hors de cet outil"]
    : ["inconnu", "ouvert avant qu'on note à quoi servaient les fils"];
}

const when = (ms: string) => {
  const at = Number(ms);
  if (!Number.isFinite(at) || at <= 0) return "";
  return new Date(at).toLocaleString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/**
 * Les fils du projet, et ce qu'ils ont coûté.
 *
 * **En lecture seule, et c'est le point.** On vient ici pour comprendre une
 * dépense, pas pour reprendre le travail — reprendre a déjà son geste, dans le
 * sélecteur de session. Ouvrir un fil ici ne démarre aucun agent, ne charge
 * aucune session : on relit un fichier.
 *
 * Le coût vient de `usage_read`, la description de `sessions_list`. Deux
 * lectures jointes sur l'identifiant plutôt qu'une commande qui referait le
 * travail des deux.
 */
export default function SessionList({
  projectId,
  costs,
}: {
  projectId: string;
  /** Par identifiant de session. Absent = fil sans consommation mesurée. */
  costs: Record<string, Cost>;
}) {
  const [list, setList] = useState<PastSession[] | null>(null);
  const [open, setOpen] = useState<PastSession | null>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);

  useEffect(() => {
    void invoke<PastSession[]>("sessions_list", { projectId })
      .then(setList)
      .catch(() => setList([]));
  }, [projectId]);

  // Le déroulé se lit par la fin — c'est là qu'est ce qu'on cherche. La
  // fenêtre de lecture est bornée côté Rust : un fil de quatre-vingt-dix
  // mégaoctets ne se charge pas en entier pour être survolé.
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
          <button {...cn(":icon")} onClick={() => setOpen(null)} title="Retour">
            <ArrowLeft size={14} strokeWidth={1.75} />
          </button>
          <span {...cn("asideTitle")}>
            {open.title || open.preview || open.id.slice(0, 8)}
          </span>
        </div>
        <div {...cn("transcript")}>
          {entries === null && <p {...cn("hint")}>Lecture du fil…</p>}
          {entries?.length === 0 && (
            <p {...cn("hint")}>Rien de lisible dans ce fil.</p>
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
        <span {...cn("asideTitle")}>Fils</span>
        {list && <span {...cn("count")}>{list.length}</span>}
      </div>

      {list === null && <p {...cn("hint")}>Lecture des sessions…</p>}
      {list?.length === 0 && <p {...cn("hint")}>Aucun fil pour ce projet.</p>}

      <div {...cn("sessions")}>
        {list?.map((s) => {
          const [label, hint] = kindOf(s);
          const c = costs[s.id];
          return (
            <button key={s.id} {...cn("session")} onClick={() => setOpen(s)}>
              <span {...cn("sessionTop")}>
                <span {...cn("kind", label)} title={hint}>
                  {label}
                </span>
                <span {...cn("date")}>{when(s.started)}</span>
                {c && (
                  <span {...cn("sessionCost")}>
                    {c.cost < 10 ? c.cost.toFixed(2) : Math.round(c.cost)} $
                  </span>
                )}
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
