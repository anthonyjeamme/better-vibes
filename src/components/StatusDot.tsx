import getClassName from "../lib/classname";
import { translate } from "../i18n";
import styles from "./StatusDot.module.scss";

const cn = getClassName(styles);

/**
 * Status dot, shared by everything that has a lifecycle.
 *
 * One visual vocabulary across the whole application:
 *   off · starting (pulsing amber) · ready (green) · failed (red)
 *
 * `wait` is not a cosmetic detail: alive ≠ ready. A process that has been
 * launched is useless until its port answers.
 */
export type Status = "off" | "wait" | "on" | "err";

export default function StatusDot({
  status,
  size = 7,
}: {
  status: Status;
  size?: number;
}) {
  return (
    <span
      {...cn("StatusDot", { status })}
      style={{ width: size, height: size, flexBasis: size }}
    />
  );
}

/**
 * The wording that goes with it, so it isn't rewritten in ten places.
 *
 * `translate` rather than `useT`: this is a plain function, called from render
 * bodies that already re-render on a locale change through their own `useT`.
 */
export function statusLabel(status: Status): string {
  switch (status) {
    case "wait":
      return translate("status.starting");
    case "on":
      return translate("status.ready");
    case "err":
      return translate("status.failed");
    default:
      return translate("status.off");
  }
}
