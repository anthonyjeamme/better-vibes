import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import { Markdown } from "./Markdown";
import CopyButton from "./CopyButton";
import styles from "./Document.module.scss";

const cn = getClassName(styles);

interface Doc {
  path: string;
  name: string;
  text: string;
}

/**
 * Un fichier du dépôt, lu dans un onglet.
 *
 * **En lecture, et c'est un choix.** Un onglet qui écrirait serait un second
 * éditeur à côté de celui des notes, avec la même question qu'on a laissée
 * ouverte : le fichier qu'un agent réécrit pendant qu'on tape dedans. Et
 * « relis la spec » ne demande pas d'écrire. Le jour où éditer aura un sens,
 * ça se décidera avec la question de la concurrence, pas avant elle.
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
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setError(null);
    invoke<Doc>("document_read", { projectId, path })
      .then((d) => alive && setDoc(d))
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path]);

  /**
   * Markdown pour ce qui en est, tel quel pour le reste.
   *
   * On ne devine pas au contenu : l'extension est ce que l'auteur a décidé, et
   * rendre un fichier `.txt` comme du markdown transformerait ses tirets en
   * listes. Ce qui n'est pas du markdown s'affiche en chasse fixe, sans césure —
   * un fichier de code se lit ligne à ligne ou ne se lit pas.
   */
  const asMarkdown = /\.(md|markdown|mdx)$/i.test(path);

  return (
    <div {...cn("Document")}>
      <div {...cn("head")}>
        {/* Le chemin entier, pas seulement le nom : l'onglet porte déjà le nom,
            et ce qu'on veut savoir ici c'est **où** dans le projet. */}
        <span {...cn("where")}>{path}</span>
        {doc && (
          <CopyButton text={doc.text} className={cn("copy").className} />
        )}
      </div>

      <div {...cn("body")}>
        {error && <p {...cn("failed")}>{error}</p>}
        {!error && !doc && <p {...cn("waiting")}>…</p>}
        {doc &&
          (asMarkdown ? (
            <Markdown projectId={projectId}>{doc.text}</Markdown>
          ) : (
            <pre {...cn("plain")}>{doc.text}</pre>
          ))}
      </div>
    </div>
  );
}
