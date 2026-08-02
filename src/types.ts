export type ProjectStatus = "active" | "archived";

export interface Project {
  id: string;
  path: string;
  name: string;
  status: ProjectStatus;
  createdAt: number;
  lastOpenedAt: number | null;
  /** The folder no longer exists on disk. */
  missing: boolean;
  /** Stable hue derived from the id — charter §7, recognisable at a glance. */
  accent: number;
  /** The group it's filed under. Empty = none. */
  group: string;
}

export interface OpenOutcome {
  /** The project was already open elsewhere: that window was raised instead. */
  focusedElsewhere: boolean;
  project: Project | null;
}

/** What the current window must show, deduced from its Tauri label. */
export type WindowRoute =
  | { kind: "launcher" }
  | { kind: "project"; projectId: string }
  | { kind: "preview"; target: string; title: string; projectId: string };
