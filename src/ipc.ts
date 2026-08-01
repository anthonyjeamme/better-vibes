import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { OpenOutcome, Project, ProjectStatus, WindowRoute } from "./types";

/** Le label de la fenêtre courante — sert d'identité côté Rust. */
export function windowLabel(): string {
  return getCurrentWindow().label;
}

/**
 * Le label donne la route **initiale** seulement. Ensuite on navigue dans la
 * fenêtre courante — modèle VS Code.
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
  // La navigation est inscrite dans l'URL : un rechargement (Ctrl+R) ne doit
  // pas ramener à la liste des projets.
  const open = q.get("project");
  if (open) return { kind: "project", projectId: open };

  return { kind: "launcher" };
}

/** Inscrit la route courante dans l'URL, sans ajouter d'entrée d'historique. */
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
  /** Ouvre le sélecteur de dossier natif. `null` si annulé. */
  pickProject: () => invoke<Project | null>("pick_project"),
  setStatus: (id: string, status: ProjectStatus) =>
    invoke<Project[]>("set_project_status", { id, status }),
  /** Ranger un projet. Un nom vide l'en sort. */
  setGroup: (id: string, group: string) =>
    invoke<Project[]>("set_project_group", { id, group }),
  /** Renommer un groupe, donc tous les projets qui le portent. */
  renameGroup: (from: string, to: string) =>
    invoke<Project[]>("rename_project_group", { from, to }),
  rename: (id: string, name: string) =>
    invoke<Project[]>("rename_project", { id, name }),
  forget: (id: string) => invoke<Project[]>("forget_project", { id }),
  /**
   * Ouvre dans la fenêtre courante. Si le projet est déjà affiché dans une
   * autre fenêtre, celle-ci passe au premier plan et `focusedElsewhere` est
   * vrai — on ne navigue pas.
   */
  openProject: (id: string) =>
    invoke<OpenOutcome>("open_project", { id, currentLabel: windowLabel() }),
  /** Cette fenêtre ne tient plus de projet. */
  releaseProject: () =>
    invoke<void>("release_project", { currentLabel: windowLabel() }),
  /** L'action explicite : une nouvelle fenêtre OS sur ce projet. */
  openProjectInNewWindow: (id: string) =>
    invoke<void>("open_project_in_new_window", {
      id,
      currentLabel: windowLabel(),
    }),
  /** Nouvelle fenêtre vide, sur l'accueil. */
  newWindow: () => invoke<void>("new_window"),
  revealInExplorer: (id: string) => invoke<void>("reveal_in_explorer", { id }),
};
