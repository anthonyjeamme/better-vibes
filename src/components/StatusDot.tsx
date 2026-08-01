import getClassName from "../lib/classname";
import styles from "./StatusDot.module.scss";

const cn = getClassName(styles);

/**
 * Pastille d'état, partagée par tout ce qui a un cycle de vie.
 *
 * Un seul vocabulaire visuel dans toute l'application :
 *   éteint · démarrage (jaune qui pulse) · prêt (vert) · en échec (rouge)
 *
 * `wait` n'est pas un détail cosmétique : vivant ≠ prêt. Un processus lancé ne
 * sert à rien tant que son port ne répond pas.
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

/** Le libellé qui va avec, pour ne pas le réécrire à dix endroits. */
export function statusLabel(status: Status): string {
  switch (status) {
    case "wait":
      return "starting…";
    case "on":
      return "prêt";
    case "err":
      return "arrêté en échec";
    default:
      return "arrêté";
  }
}
