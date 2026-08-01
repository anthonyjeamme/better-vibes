export type ProjectStatus = "active" | "archived";

export interface Project {
  id: string;
  path: string;
  name: string;
  status: ProjectStatus;
  createdAt: number;
  lastOpenedAt: number | null;
  /** Le dossier n'existe plus sur le disque. */
  missing: boolean;
  /** Teinte stable dérivée de l'id — charte §7, reconnaissable d'un coup d'œil. */
  accent: number;
  /** Le groupe où il est rangé. Vide = aucun. */
  group: string;
}

export interface OpenOutcome {
  /** Le projet était déjà ouvert ailleurs : cette fenêtre-là a été remontée. */
  focusedElsewhere: boolean;
  project: Project | null;
}

/** Ce que la fenêtre courante doit afficher, déduit de son label Tauri. */
export type WindowRoute =
  | { kind: "launcher" }
  | { kind: "project"; projectId: string }
  | { kind: "preview"; target: string; title: string; projectId: string };
