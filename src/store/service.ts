import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { idle, startBridge } from "./bridge";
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
 * Pas d'écran ici, et pas de React : rien de ce module ne dessine.
 */
export const isService = getCurrentWindow().label === "service";

/** Ce qu'une fenêtre visible attend avant de proposer de porter le pont : le
 *  temps que le service, né avant elle, ait pris les verrous. Elle reste
 *  candidate — si le service meurt, le pont change de porteur tout seul. */
export const SERVICE_HEAD_START_MS = 4_000;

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
  const boot = await invoke<{ pair: string | null }>("service_boot").catch(() => ({ pair: null }));
  if (boot.pair) {
    await remote
      .pair(boot.pair)
      .catch((e) => log(`appairage refusé : ${e instanceof Error ? e.message : String(e)}`));
  }

  remote.start();
  startBridge();
  startOrgSend();

  setTimeout(() => void updateWhenAlone(), 10 * 60_000);
  setInterval(() => void updateWhenAlone(), UPDATE_EVERY_MS);
}
