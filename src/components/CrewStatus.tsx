import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { Archive, Bot, Check, CircleHelp, LoaderCircle, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { locale, useT } from "../i18n";
import { streamOf } from "../store/agentStream";
import { useCrew, type CrewTalk } from "../store/crewWatch";
import { openConversation } from "../store/openConversation";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu";
import styles from "./CrewStatus.module.scss";

const cn = getClassName(styles);

/** Au-delà, le menu serait une liste à lire ; les plus anciennes s'archivent. */
const SHOWN = 12;

const when = (at: number) =>
  at
    ? new Date(at).toLocaleString(locale() === "fr" ? "fr-FR" : "en-US", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

/**
 * **Ce que les agents autonomes font en fond**, en un seul point qui se met à
 * jour : il s'allume quand l'un d'eux travaille, et s'ouvre sur leurs
 * conversations. Absent tant qu'il n'y en a pas.
 */
export default function CrewStatus({ projectId }: { projectId: string }) {
  const t = useT();
  const talks = useCrew(projectId);
  const busy = talks.filter((c) => c.is === "busy").length;
  const waits = talks.some((c) => c.is === "waits" || c.is === "failed");
  // Celles qui ont fini proprement se rangent seules : restent les échecs, et
  // celles que l'agent ou l'humain n'a pas closes.
  const done = talks.filter((c) => c.is === "done" || c.is === "failed");

  const archive = async (gone: CrewTalk[]) => {
    for (const c of gone) {
      void streamOf(c.id).stop();
      await invoke("conversation_archive", { projectId, id: c.id }).catch((e) =>
        console.warn("[crew]", e)
      );
    }
    await emit("conversations://changed", { projectId });
  };

  const icon = (c: CrewTalk) => {
    const p = { size: 13, strokeWidth: 1.75 };
    if (c.is === "busy") return <LoaderCircle {...p} {...cn("spin")} />;
    if (c.is === "failed") return <TriangleAlert {...p} />;
    return c.is === "waits" ? <CircleHelp {...p} /> : <Check {...p} />;
  };
  const items: ContextMenuItem[] = talks.slice(0, SHOWN).map((c) => ({
    label: [c.title || "Untitled", when(c.started)].filter(Boolean).join(" · "),
    icon: icon(c),
    onSelect: () => openConversation(c.id),
  }));
  if (done.length > 0) {
    items.push("separator", {
      label: t("crew.archive", { count: done.length }),
      icon: <Archive size={13} strokeWidth={1.75} />,
      onSelect: () => void archive(done),
    });
  }
  const label = busy ? t("crew.busy", { count: busy }) : t("crew.title");
  const menu = useContextMenu(items, { anchor: true, head: label });

  if (talks.length === 0) return null;
  return (
    <>
      <button
        {...cn("CrewStatus", { busy: busy > 0, waits })}
        title={label}
        aria-label={label}
        onClick={menu.open}
      >
        <Bot size={14} strokeWidth={1.75} />
        {(busy > 0 || waits) && <span {...cn("pip")} />}
      </button>
      {menu.portal}
    </>
  );
}
