import { FileText } from "lucide-react";
import Shot from "./Shot";
import getClassName from "../lib/classname";
import { isImage, niceName } from "../lib/path";
import styles from "./Ref.module.scss";

const cn = getClassName(styles);

/**
 * An attachment, as it appears in a message.
 *
 * The single place that decides how a referenced file is shown, so that the
 * transcript, and tomorrow whatever else names a file, can't drift apart. What
 * it dispatches on is what we know how to show: an image becomes the image,
 * anything else becomes its name.
 *
 * **Not a link.** A file we can't display gets no click, because there is
 * nothing behind it yet — an affordance that leads nowhere is worse than none.
 * The full path is in the tooltip, which is what you actually want when you're
 * checking you sent the right thing.
 */
export default function Ref({ path, block }: { path: string; block: boolean }) {
  if (isImage(path)) return <Shot path={path} inline={!block} />;

  return (
    <span {...cn("Ref", { block })} title={path}>
      <FileText size={12} strokeWidth={1.75} />
      {niceName(path)}
    </span>
  );
}
