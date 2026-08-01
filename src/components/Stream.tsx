import { useMemo, useState } from "react";
import {
  Brain,
  ChevronRight,
  FileDiff,
  Hammer,
  TriangleAlert,
  User,
} from "lucide-react";
import { diffLines } from "../lib/linediff";
import getClassName from "../lib/classname";
import type { Diff, Entry } from "../store/acpStream";
import { Markdown } from "./Markdown";
import ServiceWidget from "./ServiceWidget";
import styles from "./Stream.module.scss";

const cn = getClassName(styles);

type ToolEntry = Extract<Entry, { kind: "tool" }>;
type Group =
  | { kind: "entry"; e: Entry }
  | { kind: "tools"; items: ToolEntry[] };

/** Replie les appels d'outils consécutifs en un seul bloc. */
function group(entries: Entry[]): Group[] {
  const out: Group[] = [];
  for (const e of entries) {
    const last = out[out.length - 1];
    // Une modification de fichier n'est pas du bruit d'outil : c'est ce qu'on
    // doit relire. Elle sort du groupe repliable et vit pour elle-même.
    if (e.kind === "tool" && e.diffs?.length) {
      out.push({ kind: "entry", e });
    } else if (e.kind === "tool") {
      if (last?.kind === "tools") last.items.push(e);
      else out.push({ kind: "tools", items: [e] });
    } else {
      out.push({ kind: "entry", e });
    }
  }
  return out;
}

/**
 * Rendu du déroulé de l'agent. Partagé par la conversation et par le détail
 * d'une tâche — le même flux, vu de deux endroits.
 */
export default function Stream({
  entries,
  projectId,
}: {
  entries: Entry[];
  projectId: string;
}) {
  return (
    <>
      {group(entries).map((g, i) =>
        g.kind === "tools" ? (
          <ToolGroup key={i} items={g.items} />
        ) : (
          <EntryView key={i} e={g.e} projectId={projectId} />
        )
      )}
    </>
  );
}

/**
 * Les outils sont du bruit tant que rien ne cloche : replié par défaut, on ne
 * montre que le dernier.
 */
function ToolGroup({ items }: { items: ToolEntry[] }) {
  const [open, setOpen] = useState(false);
  const last = items[items.length - 1];
  const failed = items.some((t) => t.status === "failed");

  return (
    <div {...cn("tools", { failed })}>
      <button {...cn("toolsHead")} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
        <Hammer size={12} strokeWidth={1.75} />
        <span {...cn("toolsLast")}>{open ? "Tools" : last.title}</span>
        {items.length > 1 && <span {...cn("toolsCount")}>{items.length}</span>}
        {!open && (
          <span {...cn("toolState", { state: last.status })}>{last.status}</span>
        )}
      </button>

      {open && (
        <div {...cn("toolsList")}>
          {items.map((t, i) => (
            <div key={i} {...cn("toolsItem")}>
              <span>{t.title}</span>
              <span {...cn("toolState", { state: t.status })}>{t.status}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EntryView({ e, projectId }: { e: Entry; projectId: string }) {
  if (e.kind === "tool") {
    return (
      <>
        {(e.diffs ?? []).map((d, i) => (
          <DiffView key={i} diff={d} />
        ))}
      </>
    );
  }

  if (e.kind === "service") {
    return <ServiceWidget projectId={projectId} serviceId={e.serviceId} />;
  }

  if (e.kind === "error") {
    return (
      <div {...cn("error")}>
        <TriangleAlert size={14} strokeWidth={1.75} />
        <span>{e.text}</span>
      </div>
    );
  }

  if (e.kind === "thought") {
    return (
      <details {...cn("thought")}>
        <summary>
          <Brain size={12} strokeWidth={1.75} />
          Thinking
        </summary>
        <div {...cn("thoughtBody")}>{e.text}</div>
      </details>
    );
  }

  if (e.kind === "user") {
    return (
      <div {...cn("user", { steering: e.steering })}>
        <div {...cn("label")}>
          <User size={12} strokeWidth={2} />
          {e.steering ? "you, mid-turn" : "you"}
        </div>
        {/* La question posée disparaît avec son widget : sans elle, « le
            second » tout seul ne veut plus rien dire en relisant. */}
        {e.question && <div {...cn("asked")}>{e.question}</div>}
        <div {...cn("text")}>{e.text}</div>
      </div>
    );
  }

  return (
    <div {...cn("agent")}>
      <Markdown>{e.text}</Markdown>
    </div>
  );
}

/**
 * Une modification de fichier, telle qu'elle est.
 *
 * Repliée à trois lignes de résumé par défaut : sur un long tour il y en a
 * vingt, et vingt diffs dépliés ne se lisent pas mieux qu'aucun. Le décompte
 * seul suffit à décider si on veut regarder.
 */
function DiffView({ diff }: { diff: Diff }) {
  const [open, setOpen] = useState(false);
  const rows = useMemo(
    () => diffLines(diff.oldText, diff.newText),
    [diff.oldText, diff.newText]
  );
  const added = rows.filter((r) => r.op === "+").length;
  const removed = rows.filter((r) => r.op === "-").length;
  const name = diff.path.split(/[\/]/).pop() || diff.path;

  return (
    <div {...cn("diff")}>
      <button {...cn("diffHead")} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={12} strokeWidth={2} {...cn("chevron", { open })} />
        <FileDiff size={12} strokeWidth={1.75} />
        <span {...cn("diffName")} title={diff.path}>
          {name}
        </span>
        {added > 0 && <span {...cn("plus")}>+{added}</span>}
        {removed > 0 && <span {...cn("minus")}>−{removed}</span>}
      </button>

      {open && (
        <div {...cn("diffBody")}>
          {rows.map((r, i) => (
            <div key={i} {...cn("row", { add: r.op === "+", del: r.op === "-" })}>
              <span {...cn("sign")}>{r.op}</span>
              <span {...cn("code")}>{r.text || " "}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
