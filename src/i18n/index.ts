import { useEffect, useState } from "react";
import en from "./en";
import fr from "./fr";

export type Locale = "en" | "fr";

/**
 * English is the source language.
 *
 * Not a preference: it's what makes the fallback honest. Every key exists in
 * `en`, so a missing French entry shows the English sentence rather than the
 * raw key — a half-translated screen stays usable, a screen full of
 * `services.rescan` does not.
 */
export type Catalogue = typeof en;

/** A partial catalogue: whatever is missing falls back to English. */
export type Partial_<T> = { [K in keyof T]?: T[K] extends object ? Partial_<T[K]> : T[K] };

const CATALOGUES: Record<Locale, Catalogue | Partial_<Catalogue>> = { en, fr };

/**
 * The locale is a UI preference, not work state.
 *
 * So it lives in `localStorage` and not in the repository (charter §6): it
 * describes the person reading, not the project being read. It is also
 * app-wide — a project doesn't have a language.
 */
const KEY = "locale";

let current: Locale =
  (localStorage.getItem(KEY) as Locale) ??
  // The system's choice, honoured once. After that the explicit choice wins.
  (navigator.language.toLowerCase().startsWith("fr") ? "fr" : "en");

const listeners = new Set<(l: Locale) => void>();

export function locale(): Locale {
  return current;
}

export function setLocale(next: Locale): void {
  current = next;
  localStorage.setItem(KEY, next);
  listeners.forEach((fn) => fn(next));
}

/** Walks `a.b.c` through the catalogue. Returns undefined rather than throwing. */
function pick(cat: unknown, path: string[]): unknown {
  return path.reduce<unknown>(
    (node, key) =>
      node && typeof node === "object"
        ? (node as Record<string, unknown>)[key]
        : undefined,
    cat
  );
}

/**
 * Translate one key.
 *
 * `{name}` placeholders are filled from `vars`. **One string is one whole
 * sentence** — never assembled by concatenation: plural forms and word order
 * differ between languages, and a sentence built from pieces cannot be
 * translated without rebuilding it.
 */
export function translate(
  key: string,
  vars?: Record<string, string | number>
): string {
  const path = key.split(".");
  const hit = pick(CATALOGUES[current], path) ?? pick(en, path);
  if (typeof hit !== "string") return key;
  if (!vars) return hit;
  return hit.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole
  );
}

/**
 * Re-renders the component when the language changes.
 *
 * The returned function is a new one on every locale change, which is what
 * makes React redraw: a `t` captured in a closure would keep the old language
 * until something else moved.
 */
export function useT(): typeof translate {
  const [, bump] = useState(current);
  useEffect(() => {
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  return translate;
}

/** Same subscription, for the few places that need the value itself. */
export function useLocale(): Locale {
  const [value, set] = useState(current);
  useEffect(() => {
    listeners.add(set);
    return () => {
      listeners.delete(set);
    };
  }, []);
  return value;
}
