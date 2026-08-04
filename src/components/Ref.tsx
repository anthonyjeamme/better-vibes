import { FileText, X } from "lucide-react";
import Shot from "./Shot";
import getClassName from "../lib/classname";
import { isImage, niceName } from "../lib/path";
import { translate } from "../i18n";
import styles from "./Ref.module.scss";

const cn = getClassName(styles);

/**
 * An attachment, as it appears in a message.
 *
 * The single place that decides how a referenced file is shown, so that the
 * field you write in and the transcript you re-read can't drift apart. What it
 * dispatches on is what we know how to show: an image becomes the image,
 * anything else becomes its name.
 *
 * **A cross only while the message is still yours.** Sent, there is nothing to
 * take back, and the same chip appears without one — the difference between the
 * two is the whole information.
 */
export default function Ref({
  path,
  block,
  label,
  onOpen,
  onRemove,
}: {
  path: string;
  block: boolean;
  /**
   * Ce qu'on lit, quand le nom de fichier ne dit rien.
   *
   * Une tâche s'appelle `20260803120001.md` sur le disque. Afficher ça, c'est
   * exactement ce qu'on reprochait aux identifiants bruts dans le fil : un
   * nombre à quatorze chiffres n'apprend rien à personne.
   */
  label?: string;
  /**
   * Ce qu'il y a derrière, quand il y a quelque chose.
   *
   * Le commentaire ci-dessous disait « pas un lien : un fichier qu'on ne sait
   * pas afficher n'a rien derrière ». C'était vrai d'une pièce jointe et ça
   * l'est resté. Ce ne l'est plus d'une tâche ou d'une conversation : là, il y
   * a un écran qui sait l'ouvrir. L'affordance suit donc l'existence de
   * l'action, elle ne la précède pas.
   */
  onOpen?: () => void;
  onRemove?: () => void;
}) {
  if (isImage(path)) {
    return <Shot path={path} inline={!block} onRemove={onRemove} />;
  }

  return (
    <span {...cn("Ref", { block, removable: !!onRemove, live: !!onOpen })}>
      {/* Un lien **seulement s'il mène quelque part**. Un fichier qu'on ne sait
          pas afficher n'a rien derrière, et une affordance qui ne mène nulle
          part est pire que rien ; une tâche, elle, s'ouvre. Le chemin complet
          reste dans l'infobulle — c'est ce qu'on veut quand on vérifie qu'on a
          joint la bonne chose. */}
      <span
        {...cn("body")}
        title={path}
        role={onOpen ? "button" : undefined}
        tabIndex={onOpen ? 0 : undefined}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (onOpen && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onOpen();
          }
        }}
      >
        <FileText size={12} strokeWidth={1.75} />
        <span {...cn("name")}>{label || niceName(path)}</span>
      </span>
      {onRemove && (
        <button
          {...cn("x")}
          onClick={onRemove}
          title={translate("common.remove")}
        >
          <X size={10} strokeWidth={2.5} />
        </button>
      )}
    </span>
  );
}
