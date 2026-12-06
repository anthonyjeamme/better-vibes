import { invoke } from "@tauri-apps/api/core";

/**
 * **Les ateliers que personne ne voit.**
 *
 * Lancer une tâche, démarrer un fork, faire avancer un enchaînement : c'est
 * l'atelier d'un projet qui mène ce travail — la fenêtre qui le montre. Quand
 * aucune fenêtre ne le montre, la fenêtre de service en monte un, le même,
 * sans l'afficher (`windows/ServiceRoot.tsx`). Ici, la liste de ceux qui sont
 * montés, et de quoi en demander un.
 *
 * Un atelier caché n'existe que tant que personne n'a ouvert le projet : dès
 * qu'une vraie fenêtre le montre, il se retire. Deux ateliers sur un même
 * projet se marcheraient dessus — chacun prendrait les tâches de l'autre pour
 * des orphelines.
 */
let list: string[] = [];
const ready = new Set<string>();
const listeners = new Set<() => void>();
const waiters = new Map<string, ((ok: boolean) => void)[]>();
/** Le dernier signe d'activité de chacun : un atelier caché qui ne sert plus
 *  se démonte, et ses agents avec lui. */
const touched = new Map<string, number>();

function emit() {
  listeners.forEach((l) => l());
}

export const hidden = {
  list: () => list,

  watch: (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  },

  /** Demande l'atelier caché d'un projet. Rend `true` quand il est prêt,
   *  `false` si une fenêtre montre déjà le projet ou s'il n'est pas venu. */
  async mount(projectId: string): Promise<boolean> {
    touched.set(projectId, Date.now());
    if (ready.has(projectId)) return true;
    if (await invoke<boolean>("project_held", { projectId }).catch(() => false)) return false;
    if (!list.includes(projectId)) {
      list = [...list, projectId];
      emit();
    }
    return new Promise<boolean>((done) => {
      const all = waiters.get(projectId) ?? [];
      all.push(done);
      waiters.set(projectId, all);
      setTimeout(() => done(ready.has(projectId)), 20_000);
    });
  },

  /** L'atelier est chargé : ceux qui l'attendaient peuvent lui parler. */
  loaded(projectId: string) {
    if (!list.includes(projectId)) return;
    ready.add(projectId);
    touched.set(projectId, Date.now());
    void invoke("service_mounted", { projectId, on: true }).catch(() => {});
    for (const done of waiters.get(projectId) ?? []) done(true);
    waiters.delete(projectId);
  },

  touch(projectId: string) {
    if (list.includes(projectId)) touched.set(projectId, Date.now());
  },

  unmount(projectId: string) {
    if (!list.includes(projectId)) return;
    list = list.filter((x) => x !== projectId);
    ready.delete(projectId);
    touched.delete(projectId);
    void invoke("service_mounted", { projectId, on: false }).catch(() => {});
    emit();
  },

  idleSince: (projectId: string) => Date.now() - (touched.get(projectId) ?? Date.now()),
};
