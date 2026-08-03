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
  onRemove,
}: {
  path: string;
  block: boolean;
  onRemove?: () => void;
}) {
  if (isImage(path)) {
    return <Shot path={path} inline={!block} onRemove={onRemove} />;
  }

  return (
    <span {...cn("Ref", { block, removable: !!onRemove })}>
      {/* Not a link: a file we can't display has nothing behind it, and an
          affordance that leads nowhere is worse than none. The full path is in
          the tooltip, which is what you want when you're checking you attached
          the right thing. */}
      <span {...cn("body")} title={path}>
        <FileText size={12} strokeWidth={1.75} />
        <span {...cn("name")}>{niceName(path)}</span>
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
