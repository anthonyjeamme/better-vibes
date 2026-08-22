import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { OpenOutcome, Project, ProjectStatus, WindowRoute } from "./types";

/** The current window's label — serves as identity on the Rust side. */
export function windowLabel(): string {
  return getCurrentWindow().label;
}

/**
 * The label gives the **initial** route only. After that we navigate inside the
 * current window — the VS Code model.
 */
export function routeFromWindowLabel(): WindowRoute {
  const label = windowLabel();
  const q = new URLSearchParams(window.location.search);

  if (label.startsWith("preview")) {
    return {
      kind: "preview",
      target: q.get("preview") ?? "",
      title: q.get("title") ?? "aperçu",
      projectId: q.get("project") ?? "",
    };
  }
  if (label.startsWith("project:")) {
    return { kind: "project", projectId: label.slice("project:".length) };
  }
  // Navigation is recorded in the URL: a reload (Ctrl+R) must not bring you
  // back to the project list.
  const open = q.get("project");
  if (open) return { kind: "project", projectId: open };

  return { kind: "launcher" };
}

/** Records the current route in the URL, without adding a history entry. */
export function rememberRoute(projectId: string | null): void {
  const url = projectId
    ? `${window.location.pathname}?project=${encodeURIComponent(projectId)}`
    : window.location.pathname;
  window.history.replaceState({}, "", url);
}

export function setWindowTitle(title: string): void {
  void getCurrentWindow().setTitle(title);
}

export const ipc = {
  listProjects: () => invoke<Project[]>("list_projects"),
  getProject: (id: string) => invoke<Project | null>("get_project", { id }),
  /** Opens the native folder picker. `null` if cancelled. */
  pickProject: () => invoke<Project | null>("pick_project"),
  setStatus: (id: string, status: ProjectStatus) =>
    invoke<Project[]>("set_project_status", { id, status }),
  /** Files a project. An empty name takes it out. */
  setGroup: (id: string, group: string) =>
    invoke<Project[]>("set_project_group", { id, group }),
  /** Renames a group, and therefore every project carrying it. */
  renameGroup: (from: string, to: string) =>
    invoke<Project[]>("rename_project_group", { from, to }),
  rename: (id: string, name: string) =>
    invoke<Project[]>("rename_project", { id, name }),
  forget: (id: string) => invoke<Project[]>("forget_project", { id }),
  /**
   * Opens in the current window. If the project is already shown in another
   * window, that one comes to the front and `focusedElsewhere` is true — we
   * don't navigate.
   */
  openProject: (id: string) =>
    invoke<OpenOutcome>("open_project", { id, currentLabel: windowLabel() }),
  /** This window no longer holds a project. */
  releaseProject: () =>
    invoke<void>("release_project", { currentLabel: windowLabel() }),
  /** The explicit action: a new OS window on this project. */
  openProjectInNewWindow: (id: string) =>
    invoke<void>("open_project_in_new_window", {
      id,
      currentLabel: windowLabel(),
    }),
  /** A new empty window, on the home screen. */
  newWindow: () => invoke<void>("new_window"),
  revealInExplorer: (id: string) => invoke<void>("reveal_in_explorer", { id }),
  /**
   * Un fichier du projet, montré dans l'Explorateur — pas le dossier du projet.
   *
   * Le chemin peut venir d'un agent (le diff d'un tour), donc le Rust vérifie
   * qu'il tombe dans le projet avant de le donner au système. Ici on ne fait
   * que le passer.
   */
  revealFile: (project: string, path: string) =>
    invoke<void>("reveal_file", { project, path }),
  /** Le même fichier, ouvert par l'application que le système lui associe. */
  openFile: (project: string, path: string) =>
    invoke<void>("open_file", { project, path }),
};
