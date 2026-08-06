import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** Voir `subjects.rs`. Le cadrage part tel quel dans la situation du fil. */
export interface Subject {
  id: string;
  name: string;
  scope: string;
}

/**
 * Deux surfaces lisent la même liste : le panneau qui la tient, et l'anneau de
 * contexte qui propose de s'y rattacher. Elles ne se connaissent pas et ne sont
 * pas dans le même arbre — sans ce rappel, un sujet créé n'apparaîtrait dans le
 * menu qu'au prochain lancement.
 *
 * Pas de cache partagé : le fichier est minuscule, et un cache qu'on invalide
 * demande plus de soin qu'une lecture qu'on refait.
 */
const listeners = new Set<() => void>();

export function subjectsChanged(): void {
  listeners.forEach((fn) => fn());
}

export function useSubjects(projectId: string): Subject[] {
  const [list, setList] = useState<Subject[]>([]);
  useEffect(() => {
    let alive = true;
    const read = () =>
      void invoke<Subject[]>("subjects_list", { projectId })
        .then((l) => {
          if (alive) setList(l);
        })
        .catch(() => {
          if (alive) setList([]);
        });
    read();
    listeners.add(read);
    return () => {
      alive = false;
      listeners.delete(read);
    };
  }, [projectId]);
  return list;
}
