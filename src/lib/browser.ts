/**
 * Where a link opens.
 *
 * **A preference, not an obvious answer.** Some want their extensions, their
 * sessions and their devtools — the system browser. Others want the preview,
 * which can be annotated by voice and photographed. Neither is the right
 * answer, so the project says which it is.
 *
 * The rule lived inline in `Services.tsx`, where opening a service is decided.
 * It became the only place that knew, so the second surface that wanted to open
 * something — a URL printed in a log — would have had to re-decide it. The two
 * would have drifted the day the preference gained a third value, and only one
 * of them would have been fixed.
 *
 * Read at the moment of the gesture rather than held in state: it changes in a
 * settings panel, in another window, and a copy kept here would be the stale
 * one. It's one read on a click — the disk isn't in the way of anything.
 */
import { invoke } from "@tauri-apps/api/core";

export async function openUrl(
  projectId: string,
  url: string,
  title?: string
): Promise<void> {
  const settings = await invoke<Record<string, string>>("settings_read", {
    projectId,
  }).catch(() => ({}) as Record<string, string>);

  if (settings.browser === "external") {
    await invoke("open_external", { url });
    return;
  }
  await invoke("open_preview", { url, title: title ?? url, projectId });
}

/**
 * What looks like a link in ordinary text.
 *
 * `http(s)` only. A log is full of things that resemble addresses — paths,
 * packages, `host:port` on its own — and turning them into links would promise
 * something we can't deliver. A scheme is the one mark that says “this is
 * meant to be opened”.
 *
 * The trailing punctuation is left out on purpose: `see http://x/y.` ends a
 * sentence, and the full stop belongs to the sentence, not to the address. Same
 * for a closing bracket, which is nearly always the one that opened before the
 * URL.
 */
export const LINK = /https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}]/g;
