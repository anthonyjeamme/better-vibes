/**
 * Le micro, et les trois façons dont il nous a menti.
 *
 * Il est partagé par la dictée du champ et par l'annotation vocale de l'aperçu.
 * Les deux avaient le même code, et donc les mêmes défauts — l'un des deux
 * aurait fini corrigé sans l'autre.
 */

/** Le premier format que le navigateur accepte réellement d'encoder. */
export function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

/**
 * Le flux, gardé ouvert entre deux notes — mais **jamais réutilisé aveuglément**.
 *
 * Le garder évite de redemander l'autorisation et de perdre une demi-seconde à
 * chaque note. Seulement, une piste peut mourir sans nous prévenir : un
 * périphérique débranché, ou une autre application qui prend le micro — un
 * enregistreur d'écran, typiquement. On continuait alors d'enregistrer un flux
 * éteint, et le seul signe était une transcription vide, une minute plus tard,
 * sous la forme d'un message qui accusait la prise de son.
 *
 * On vérifie donc que la piste est vivante avant de s'en resservir, et on en
 * redemande une sinon.
 */
let held: MediaStream | null = null;

export async function micStream(): Promise<MediaStream> {
  const alive = held?.getAudioTracks().some((t) => t.readyState === "live");
  if (!alive) {
    held?.getTracks().forEach((t) => t.stop());
    held = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  return held!;
}

export function releaseMic() {
  held?.getTracks().forEach((t) => t.stop());
  held = null;
}

/**
 * La source était là mais ne donnait rien.
 *
 * `muted` sur une piste ne veut pas dire « coupé par l'utilisateur » : ça veut
 * dire que la source est temporairement incapable de fournir des données. C'est
 * exactement l'état dans lequel Windows met le micro quand une autre
 * application se l'accapare. On peut donc le dire au lieu de laisser croire à
 * un problème d'élocution.
 */
export function wasSilenced(s: MediaStream) {
  return s.getAudioTracks().every((t) => t.muted || t.readyState !== "live");
}

/**
 * En dessous, il ne s'est rien passé.
 *
 * Un `Alt`+clic un peu vif, un bouton effleuré : quelques dizaines de
 * millisecondes d'audio, dont personne n'attend une phrase. Ce n'est pas une
 * panne, c'est un non-évènement — et un bandeau rouge pour ça est précisément
 * le genre d'attention volée qu'on refuse ailleurs. On jette sans rien dire, et
 * sans payer l'aller-retour de transcription.
 */
export const MIN_MS = 500;
