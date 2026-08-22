import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Eye, Pencil } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { Markdown } from "./Markdown";
import CopyButton from "./CopyButton";
import Pad, { type SaveState } from "./Pad";
import styles from "./Document.module.scss";

const cn = getClassName(styles);

interface Doc {
  path: string;
  name: string;
  text: string;
  /** Rien à lire, quelque chose à voir. Voir `documents::Document`. */
  image: boolean;
  stamp: number;
}

/**
 * Le plus grand côté qu'on demande au décodeur.
 *
 * Assez pour une capture d'écran lue sur un écran dense, et borné pour la même
 * raison que la vignette : ce qui traverse jusqu'à la page est du base64, et
 * une photo d'appareil non réduite en ferait sept mégaoctets pour un cadre qui
 * en montre mille pixels de large.
 */
const SIDE = 1800;

/** Rien à lire : un document vide, ou réduit au titre qui l'a créé. */
const blank = (text: string) => /^(#[^\n]*)?$/.test(text.trim());

/**
 * Un document du dépôt : lu, et écrit.
 *
 * **Il a longtemps été en lecture seule, et c'était un choix.** Un onglet qui
 * écrirait aurait été un second éditeur à côté de celui des notes, avec la
 * même question laissée ouverte : le fichier qu'un agent réécrit pendant qu'on
 * tape dedans. Les deux motifs sont tombés ensemble. L'éditeur est le même —
 * `Pad`, sorti des notes pour ça — et l'écrasement se constate au lieu de
 * s'ignorer : le fichier voyage avec sa date, et une écriture qui ne reconnaît
 * plus le disque est refusée plutôt que passée en force. On ne verrouille
 * toujours rien ; savoir qui édite quoi reste une question ouverte, et elle
 * n'avait pas à bloquer celle-ci.
 *
 * **Deux façons de le regarder, et le défaut dépend du fichier.** Un markdown
 * rendu est ce qu'on veut quand on vient relire une spec ; sa source est ce
 * qu'on veut quand on vient l'écrire. Un document vide — celui qu'on vient de
 * créer — n'a rien à faire lire : il s'ouvre dans l'éditeur, sans qu'on ait eu
 * à lui transmettre qu'il était neuf.
 *
 * Le chemin est l'identité : c'est lui qui est rangé dans l'onglet, donc rouvrir
 * le projet rouvre le document. Rien n'est copié nulle part — le dépôt reste la
 * seule version.
 */
export default function Document({
  projectId,
  path,
}: {
  projectId: string;
  /** Relatif à la racine du projet, séparateurs en `/`. */
  path: string;
}) {
  const t = useT();
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [state, setState] = useState<SaveState>("idle");
  /** Les pixels, quand le fichier en est. `null` tant qu'ils arrivent. */
  const [pixels, setPixels] = useState<string | null>(null);

  /**
   * La date du fichier telle qu'on l'a vue.
   *
   * Dans une boîte et non dans un état : elle change à chaque enregistrement,
   * et le `save` qui la relit ne doit pas être reconstruit à chaque fois — le
   * pavé remonterait son minuteur et l'écriture n'arriverait jamais.
   */
  const stamp = useRef(0);

  useEffect(() => {
    let alive = true;
    setError(null);
    setDoc(null);
    setPixels(null);
    invoke<Doc>("document_read", { projectId, path })
      .then((d) => {
        if (!alive) return;
        stamp.current = d.stamp;
        setDoc(d);
        // En deux temps : l'entête paraît tout de suite avec le chemin, et
        // l'image arrive quand elle est décodée. Un seul appel aurait laissé le
        // cadre vide pendant tout le décodage, sans dire ce qu'on attendait.
        if (d.image) {
          void invoke<string>("document_image", { projectId, path, max: SIDE })
            .then((src) => alive && setPixels(src))
            .catch((e) => alive && setError(String(e)));
        }
        // Décidé **à l'ouverture**, une fois. En le recalculant à chaque rendu,
        // le document vide qu'on est en train de remplir cesserait d'être vide
        // au premier enregistrement, et l'éditeur se refermerait sous les
        // doigts.
        setWriting(blank(d.text));
      })
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path]);

  const save = useCallback(
    async (text: string) => {
      stamp.current = await invoke<number>("document_write", {
        projectId,
        path,
        text,
        stamp: stamp.current,
      });
      // Ce qu'on vient d'écrire devient ce qu'on lira en repassant en lecture.
      // Sans ça, le rendu montrerait la version d'il y a dix minutes et on
      // croirait avoir perdu son texte.
      setDoc((d) => (d ? { ...d, text } : d));
    },
    [projectId, path]
  );

  /**
   * Markdown pour ce qui en est, tel quel pour le reste.
   *
   * On ne devine pas au contenu : l'extension est ce que l'auteur a décidé, et
   * rendre un fichier `.txt` comme du markdown transformerait ses tirets en
   * listes. Ce qui n'est pas du markdown s'affiche en chasse fixe, sans césure —
   * un fichier de code se lit ligne à ligne ou ne se lit pas.
   *
   * Et **seul le markdown s'écrit ici** : un pavé qui rendrait un fichier de
   * code avec ses puces et ses images serait un éditeur de code au rabais, et
   * l'enregistrer abîmerait son indentation. Ce qui n'est pas du markdown se lit,
   * comme avant.
   */
  const asMarkdown = /\.(md|markdown|mdx)$/i.test(path);

  const edit = asMarkdown && writing && !doc?.image;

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
    <div {...cn("Document")}>
      <div {...cn("head")}>
        {/* Le chemin entier, pas seulement le nom : l'onglet porte déjà le nom,
            et ce qu'on veut savoir ici c'est **où** dans le projet. */}
        <span {...cn("where")}>{path}</span>
        {edit && <span {...cn("state", { state })}>{said}</span>}
        {doc && asMarkdown && (
          <button
            {...cn("mode")}
            title={edit ? t("document.read") : t("document.write")}
            onClick={() => setWriting(!edit)}
          >
            {edit ? (
              <Eye size={12} strokeWidth={1.75} />
            ) : (
              <Pencil size={12} strokeWidth={1.75} />
            )}
          </button>
        )}
        {/* Rien à copier d'une image : le bouton s'en va plutôt que de promettre
            un presse-papiers vide. */}
        {doc && !doc.image && (
          <CopyButton text={doc.text} className={cn("copy").className} />
        )}
      </div>

      <div {...cn("body", { edit })}>
        {error && <p {...cn("failed")}>{error}</p>}
        {!error && !doc && <p {...cn("waiting")}>…</p>}
        {doc?.image && !error && (
          <div {...cn("picture")}>
            {pixels ? (
              <img src={pixels} alt={doc.name} />
            ) : (
              <p {...cn("waiting")}>…</p>
            )}
          </div>
        )}

        {doc &&
          !doc.image &&
          (edit ? (
            // Un pavé par fichier : voir `Pad`. Sans la clé, passer d'un
            // document à l'autre laisserait un enregistrement en vol écrire
            // dans le mauvais.
            <Pad
              key={path}
              projectId={projectId}
              initial={doc.text}
              save={save}
              onState={setState}
              bare
            />
          ) : asMarkdown ? (
            <Markdown projectId={projectId}>{doc.text}</Markdown>
          ) : (
            <pre {...cn("plain")}>{doc.text}</pre>
          ))}
      </div>
    </div>
  );
}
