import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import getClassName from "../lib/classname";
import { subscribe } from "../lib/subscribe";
import { tasks as taskApi, type Task } from "../tasks";
import { openTask } from "../store/openTask";
import StateIcon from "./TaskStateIcon";
import styles from "./TaskChip.module.scss";

const cn = getClassName(styles);

/** What a task identifier looks like: `tasks.rs` builds it from the date. */
export const TASK_ID = /^\d{14}$/;

/**
 * One read per project, shared by every chip on screen.
 *
 * An agent's answer can mention the same six identifiers in a table, a list
 * and a paragraph. Fetching per chip would be twenty reads of the same folder
 * to draw twenty labels; they all want the same list, so they all wait on the
 * same promise.
 */
const cache = new Map<string, Promise<Task[]>>();
const watchers = new Set<() => void>();
let watching = false;

function tasksOf(projectId: string): Promise<Task[]> {
  const hit = cache.get(projectId);
  const p = hit ?? taskApi.list(projectId).catch(() => [] as Task[]);
  if (!hit) cache.set(projectId, p);
  // The tasks live in files and the agent writes them while we watch. One
  // listener for the whole application: the event says “re-read”, and every
  // chip on screen redraws with what it finds.
  if (!watching) {
    watching = true;
    subscribe(
      listen("tasks://changed", () => {
        cache.clear();
        watchers.forEach((fn) => fn());
      })
    );
  }
  return p;
}

/**
 * A task, named, where the agent only wrote its number.
 *
 * `20260801161000` says nothing — you have to go and look it up, which is the
 * one thing the tool exists to spare you. The identifier is what the *agent*
 * needs to designate a task; what a human needs is its title, its state, and a
 * way in.
 *
 * The same move as `ServiceWidget`: the model produces data, the client
 * produces the display (§3).
 *
 * **It never lies.** An identifier that matches nothing — a task deleted since,
 * a number that was never one — is left exactly as the agent wrote it. A chip
 * that named the wrong task would be worse than no chip at all.
 */
export default function TaskChip({
  projectId,
  id,
}: {
  projectId: string;
  id: string;
}) {
  const [task, setTask] = useState<Task | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    const read = () => {
      void tasksOf(projectId).then((list) => {
        if (alive) setTask(list.find((t) => t.id === id) ?? null);
      });
    };
    read();
    watchers.add(read);
    return () => {
      alive = false;
      watchers.delete(read);
    };
  }, [projectId, id]);

  // Unknown, or not read yet: the identifier, as it was written. No skeleton
  // and no flicker — the list arrives in a few milliseconds, and a chip that
  // pulsed before settling would draw the eye to the least interesting thing
  // on the line.
  if (!task) return <code>{id}</code>;

  return (
    <button
      {...cn("TaskChip")}
      onClick={() => openTask(id)}
      title={id}
    >
      {/* La même forme que dans le panneau, et c'est la raison d'être de
          `TaskStateIcon` : la puce d'une conversation et la ligne de la liste
          désignent la même tâche, côte à côte à l'écran. La pastille les
          rangeait toutes deux sous le même ambre — « en cours », « à cadrer »
          et « à valider » indiscernables — et la corriger d'un seul côté aurait
          fait dire deux choses différentes au même état. */}
      <span {...cn("state", { state: task.state })}>
        <StateIcon state={task.state} size={11} />
      </span>
      <span {...cn("title")}>{task.title}</span>
    </button>
  );
}
