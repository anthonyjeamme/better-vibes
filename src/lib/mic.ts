/**
 * The microphone, and the three ways it lied to us.
 *
 * It is shared by the field's dictation and by the preview's voice
 * annotation. Both had the same code, and therefore the same flaws — one of
 * the two would have ended up fixed without the other.
 */

/** The first format the browser actually agrees to encode. */
export function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

/**
 * The stream, held open between two notes — but **never blindly reused**.
 *
 * Holding it avoids asking for permission again and losing half a second on
 * every note. Except a track can die without telling us: a device unplugged,
 * or another application taking the microphone — a screen recorder,
 * typically. We then kept recording a dead stream, and the only sign was an
 * empty transcription a minute later, in the shape of a message blaming the
 * recording.
 *
 * So we check the track is alive before reusing it, and ask for another one
 * otherwise.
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
 * The source was there but gave nothing.
 *
 * `muted` on a track does not mean “muted by the user”: it means the source
 * is temporarily unable to supply data. That is exactly the state Windows
 * puts the microphone in when another application grabs it. So we can say it,
 * instead of letting someone think they mumbled.
 */
export function wasSilenced(s: MediaStream) {
  return s.getAudioTracks().every((t) => t.muted || t.readyState !== "live");
}

/**
 * Below this, nothing happened.
 *
 * A slightly quick `Alt`+click, a button brushed against: a few dozen
 * milliseconds of audio, from which nobody expects a sentence. That isn't a
 * failure, it's a non-event — and a red banner for it is precisely the kind of
 * stolen attention we refuse elsewhere. We drop it without a word, and without
 * paying for the transcription round trip.
 */
export const MIN_MS = 500;
