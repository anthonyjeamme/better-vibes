import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { NotebookPen } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Pad, { type SaveState } from "./Pad";
import styles from "./Notes.module.scss";

const cn = getClassName(styles);

/**
 * Où la note vit, tel qu'on l'écrirait dans un terminal.
 *
 * Recopié de `notes.rs` plutôt que demandé au disque : le chemin y est deux
 * constantes figées — un projet ne choisit pas où sont ses notes —, et un
 * aller-retour pour lire ce qui ne peut pas varier ferait clignoter la bande à
 * chaque ouverture d'onglet.
 */
const WHERE = ".better-vibes/notes.md";

/**
 * Scratch notes — capturing costs nothing.
 *
 * No form, no required field, no imposed structure. You write anything, it
 * saves itself into `<project>/.better-vibes/notes.md`.
 *
 * **The same editor as the message field**, and that is the whole change. It
 * was a `textarea`, so a screenshot could not go in — while a screenshot is
 * precisely what a note is often about: the thing you saw and want to come back
 * to. Rebuilding a second way of pasting an image, beside the one that already
 * works, would have been two behaviours to keep in step for one gesture.
 *
 * Ce fichier ne tient plus que la lecture et l'écriture : l'éditeur est
 * `Pad`, qu'un document du dépôt monte de la même façon. Ce qui reste ici est
 * exactement ce qui distingue une note d'un document — un chemin fixe, et le
 * fait qu'elle n'a jamais besoin d'être créée.
 */
export default function Notes({
  projectId,
  bare = false,
}: {
  projectId: string;
  /**
   * Dans un onglet qui s'appelle déjà « Notes ».
   *
   * Le carnet y était annoncé trois fois : le nom de l'onglet, le titre du
   * panneau, et un cadre autour de l'éditeur à l'intérieur d'un cadre. On
   * garde ce qui informe — l'état d'enregistrement, le trombone — et on retire
   * ce qui répète. Dans le tiroir latéral, où rien d'autre ne le nomme, le
   * titre reste.
   */
  bare?: boolean;
}) {
  const t = useT();
  const [initial, setInitial] = useState<string | null>(null);
  const [state, setState] = useState<SaveState>("idle");

  useEffect(() => {
    let alive = true;
    setInitial(null);
    invoke<string>("read_notes", { id: projectId })
      .then((md) => alive && setInitial(md))
      // L'échec de lecture se dit par le pavé, comme celui d'écriture : c'est
      // la même ligne rouge, au même endroit, et une note qu'on n'a pas pu
      // lire n'a pas à s'annoncer autrement qu'une note qu'on n'a pas pu
      // enregistrer.
      .catch(() => alive && setInitial(""));
    return () => {
      alive = false;
    };
  }, [projectId]);

  const save = useCallback(
    (content: string) => invoke<void>("write_notes", { id: projectId, content }),
    [projectId]
  );

  const said =
    state === "dirty"
      ? "…"
      : state === "saving"
        ? t("notes.saving")
        : state === "saved"
          ? t("notes.saved")
          : state === "error"
            ? t("notes.failed")
            : "";

  return (
    <div {...cn(":panel", "Notes", { bare })}>
      {/* Dans un onglet, le titre est sur l'onglet — mais l'onglet ne dit ni où
          le fichier vit, ni que ce qu'on tape est enregistré. C'est exactement
          ce que garde la bande, et rien d'autre : le nom et l'icône restent à
          l'onglet, qui les porte déjà. Dans le tiroir latéral, où rien ne nomme
          la note, le titre reste. */}
      {bare ? (
        <div {...cn("head")}>
          <span {...cn("where")}>{WHERE}</span>
          <span {...cn("state", { state })}>{said}</span>
        </div>
      ) : (
        <div {...cn(":panel-title")}>
          <NotebookPen size={12} strokeWidth={1.75} />
          {t("notes.title")}
          <span {...cn("state", { state })}>{said}</span>
        </div>
      )}

      {/* Un pavé par projet : voir `Pad`. Changer de projet sans remonter
          laisserait un enregistrement en vol partir dans les notes de
          l'autre. */}
      <Pad
        key={projectId}
        projectId={projectId}
        initial={initial}
        save={save}
        onState={setState}
        bare={bare}
      />
    </div>
  );
}
