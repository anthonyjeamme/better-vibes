import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { subscribe } from "../lib/subscribe";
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

  /**
   * **Une note ajoutée d'ailleurs — depuis le téléphone.**
   *
   * Le pavé tient sa copie du fichier et la réécrit en entier à chaque
   * enregistrement : sans rien faire, la note ajoutée serait effacée au
   * prochain mot tapé ici. Au repos, on relit le fichier et on refait le pavé.
   * En pleine saisie, on laisse finir, puis on rajoute la note derrière ce qui
   * vient d'être enregistré.
   */
  const [rev, setRev] = useState(0);
  const busy = state === "dirty" || state === "saving";
  // Lu au moment où l'on décide, pas au moment où l'écoute s'est posée :
  // l'écoute ne se refait pas à chaque frappe.
  const busyNow = useRef(busy);
  busyNow.current = busy;
  /** Les notes arrivées pendant la saisie, chacune avec son projet. */
  const late = useRef<{ projectId: string; added: string }[]>([]);

  /**
   * Relit le fichier et refait le pavé — **seulement au repos**. Si l'on s'est
   * remis à taper entre-temps, on ne refait rien : remonter le pavé perdrait
   * la frappe en cours. La note repasse alors par la file des retardataires.
   */
  const reload = useCallback(
    (added?: string) => {
      void invoke<string>("read_notes", { id: projectId })
        .then((md) => {
          if (busyNow.current) {
            if (added) late.current.push({ projectId, added });
            return;
          }
          setInitial(md);
          setRev((n) => n + 1);
        })
        .catch(() => {});
    },
    [projectId]
  );

  useEffect(
    () =>
      subscribe(
        listen<{ projectId: string; added: string }>("notes://changed", (e) => {
          if (e.payload.projectId !== projectId) return;
          if (busyNow.current) late.current.push(e.payload);
          else reload(e.payload.added);
        })
      ),
    [projectId, reload]
  );

  // La saisie est enregistrée : ce qu'elle a pu écraser est remis derrière.
  useEffect(() => {
    if (busy) return;
    const missing = late.current.filter((l) => l.projectId === projectId).map((l) => l.added);
    late.current = [];
    if (missing.length === 0) return;
    void invoke<string>("read_notes", { id: projectId })
      .then((md) => {
        if (busyNow.current) {
          missing.forEach((added) => late.current.push({ projectId, added }));
          return;
        }
        const lost = missing.filter((m) => !md.includes(m));
        if (lost.length === 0) return reload();
        const next = `${md.trimEnd()}\n\n${lost.join("\n\n")}\n`;
        return invoke<void>("write_notes", { id: projectId, content: next }).then(() => reload());
      })
      .catch(() => {});
  }, [busy, projectId, reload]);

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
        key={`${projectId}:${rev}`}
        projectId={projectId}
        initial={initial}
        save={save}
        onState={setState}
        bare={bare}
      />
    </div>
  );
}
