import { useEffect, useRef, useState, type ReactNode } from "react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import styles from "./Help.module.scss";

const cn = getClassName(styles);

/**
 * Un point d'interrogation, et l'explication derrière.
 *
 * Chaque réglage traînait son paragraphe, ouvert en permanence. Trois lignes
 * pour dire pourquoi un seuil vaut 300 000, c'est utile **une fois** — la
 * deuxième, c'est du bruit entre le nom du réglage et le bouton qu'on vient
 * cliquer. L'écran ne se lisait plus, il se traversait.
 *
 * Le texte ne disparaît pas pour autant : il est à un clic, au même endroit à
 * chaque fois. C'est le repli, pas la coupe — ce qu'on a écrit vaut toujours,
 * c'est sa présence permanente qui ne valait pas.
 *
 * Sorti des réglages du projet le jour où les préférences ont pris la même
 * forme : deux écrans de réglages, la même bulle, et un composant vaut mieux
 * que deux feuilles de style qui se recopient.
 */
export default function Help({ children }: { children: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  // Un clic ailleurs referme. Une bulle qu'il faut refermer là où on l'a
  // ouverte oblige à revenir en arrière ; celle-ci s'efface devant le geste
  // suivant, quel qu'il soit.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  return (
    <span {...cn("helpWrap")} ref={box}>
      <button
        {...cn("help", { on: open })}
        aria-label={t("common.help")}
        onClick={() => setOpen(!open)}
      >
        ?
      </button>
      {open && <span {...cn("bubble")}>{children}</span>}
    </span>
  );
}

/**
 * `like this` inside a translated sentence becomes a <code> element.
 *
 * The alternative was to cut the sentence into three strings around the markup,
 * which is exactly what a translator cannot reassemble: word order isn't the
 * same in every language. The sentence stays whole in the catalogue, and the
 * backticks travel with it.
 */
export function code(sentence: string) {
  return sentence
    .split(/`([^`]+)`/)
    .map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}
