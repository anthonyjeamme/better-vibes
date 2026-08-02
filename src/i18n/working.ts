import { locale } from "./index";

/**
 * What we say while the agent is working.
 *
 * It says **nothing** — and that's the whole design. A word picked from a list
 * carries no information about what is happening; what it carries is that
 * something *is* happening. That's exactly the question being asked when the
 * screen has gone quiet for twenty seconds: is it thinking, or is it stuck?
 *
 * A real status would be worse. The agent's steps arrive in bursts and stop
 * for a minute at a time; a line that said “reading file.ts” and then froze
 * would look more broken than a line that admits it's only ticking. And the
 * charter is plain about the rest — watching an agent work is what we want to
 * stop doing, so the one thing shown must not be worth reading twice.
 *
 * Not in the catalogue: a catalogue maps a key to a sentence, and these are a
 * list to draw from. Kept whole per language rather than translated one by
 * one — the joke isn't the same in two languages, and a literal translation of
 * “Noodling” is worth nothing.
 */
const WORDS: Record<string, string[]> = {
  en: [
    "Pondering",
    "Noodling",
    "Percolating",
    "Mulling",
    "Tinkering",
    "Untangling",
    "Rummaging",
    "Whittling",
    "Puzzling",
    "Brewing",
    "Deliberating",
    "Digging",
    "Wrangling",
    "Simmering",
    "Fiddling",
    "Sifting",
    "Chewing",
    "Scheming",
    "Unpicking",
    "Ruminating",
  ],
  fr: [
    "Cogitation",
    "Mijotage",
    "Tergiversation",
    "Bricolage",
    "Démêlage",
    "Rumination",
    "Tâtonnement",
    "Fouille",
    "Infusion",
    "Gribouillage",
    "Décorticage",
    "Élucubration",
    "Macération",
    "Farfouillage",
    "Triturage",
    "Réflexion",
    "Bidouillage",
    "Manigance",
    "Marinade",
    "Rêvasserie",
  ],
};

/**
 * The word for a given second of a given turn.
 *
 * Derived, never drawn at random: the same turn at the same second always
 * shows the same word, so a re-render doesn't reshuffle it under your eyes.
 * The turn's start seeds the offset, which is enough for two turns in a row
 * not to open on the same word.
 */
export function workingWord(since: number, seconds: number): string {
  const list = WORDS[locale()] ?? WORDS.en;
  // A new word every four seconds: slow enough not to be a slot machine, quick
  // enough that a frozen line is obviously frozen.
  const step = Math.floor(seconds / 4) + Math.floor(since / 1000);
  return list[((step % list.length) + list.length) % list.length];
}
