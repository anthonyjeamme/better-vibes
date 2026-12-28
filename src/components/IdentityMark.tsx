import getClassName from "../lib/classname";
import { identityName, type Identity } from "../store/identities";
import styles from "./Identities.module.scss";

const cn = getClassName(styles);

/** Whose page this is: its colour and its name, everywhere the same. */
export default function IdentityMark({ identity }: { identity: Identity }) {
  return (
    <span {...cn("mark")} data-accent={identity.accent}>
      {identityName(identity)}
    </span>
  );
}
