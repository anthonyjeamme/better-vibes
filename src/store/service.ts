import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { followed, idle, startBridge } from "./bridge";
import { sweep } from "./compact";
import { hidden } from "./hidden";
import { startOrgSend } from "./orgs";
import { prefs } from "./prefs";
import { remote } from "./remote";

/**
 * **La fenêtre de service : ce que le poste fait quand personne ne regarde.**
 *
 * Une fenêtre jamais montrée (`src-tauri/src/service.rs`) qui porte le pont
 * vers l'extérieur — publier, écouter les demandes, rendre les réponses. Elle
 * naît avant les autres et prend donc les verrous du pont ; les fenêtres qu'on
 * voit n'ont plus à le porter, et les fermer ne coupe rien.
 *
 * Pas d'écran ici : rien de ce module ne dessine.
 */
export const isService = getCurrentWindow().label === "service";

/** Vers le journal du poste : une fenêtre sans écran n'a pas d'autre voix. Le
 *  canal est celui des erreurs — on n'y écrit donc que des échecs. */
function log(message: string) {
  void invoke("report_boot_error", { label: "service", message }).catch(() => {});
}

/**
 * La mise à jour d'un poste sans fenêtre. Personne n'est là pour cliquer sur
 * « installer » : on le fait quand rien ne tourne et que personne ne
 * travaille dessus — aucune fenêtre visible, aucun tour en cours. Installer
 * ferme l'application, donc les agents : jamais au milieu d'un travail.
 */
const UPDATE_EVERY_MS = 6 * 3_600_000;
async function updateWhenAlone() {
  if (import.meta.env.DEV) return;
  try {
    if (!(await invoke<boolean>("service_background"))) return;
    if (!(await invoke<boolean>("service_alone"))) return;
    if (!idle()) return;
    const update = await check();
    if (!update) return;
    // Relu juste avant : le téléchargement se décide maintenant, pas il y a
    // une seconde.
    if (!idle() || !(await invoke<boolean>("service_alone"))) return;
    // Le relanceur ne doit pas ouvrir l'exécutable pendant qu'on le remplace.
    await invoke("service_before_update").catch(() => {});
    await update.downloadAndInstall();
    await relaunch();
  } catch (e) {
    log(`mise à jour : ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function startService() {
  await prefs.whenReady();
  // Construit le client et relit la session gardée, comme `useRemote` le fait
  // dans une fenêtre.
  remote.client();

  // `--pair CODE` : un poste sans écran s'appaire à son lancement.
  const boot = await invoke<{ pair: string | null; trial?: boolean }>("service_boot").catch(
    () => ({ pair: null, trial: false })
  );
  // La version d'essai tourne à côté de l'application de tous les jours :
  // ni téléphone, ni messages d'organisation — c'est l'autre qui répond.
  if (boot.trial) {
    log("version d'essai : pont du téléphone éteint");
    return;
  }
  if (boot.pair) {
    await remote
      .pair(boot.pair)
      .catch((e) => log(`appairage refusé : ${e instanceof Error ? e.message : String(e)}`));
  }

  remote.start();
  startBridge();
  startOrgSend();

  // Le compactage automatique des fils que le pont suit seul. Une fenêtre le
  // fait pour les siens (`useAutoCompact`) ; un projet sans fenêtre n'avait
  // personne. Les projets dont l'atelier caché est monté s'en chargent déjà.
  setInterval(() => {
    for (const p of followed) {
      if (hidden.list().includes(p)) continue;
      void invoke<boolean>("project_held", { projectId: p })
        .then((held) => (held ? undefined : sweep(p)))
        .catch(() => {});
    }
  }, 60_000);

  setTimeout(() => void updateWhenAlone(), 10 * 60_000);
  setInterval(() => void updateWhenAlone(), UPDATE_EVERY_MS);
}
