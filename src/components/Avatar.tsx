import getClassName from "../lib/classname";
import { useAvatar } from "../store/avatar";
import { NAME, usePrefs } from "../store/prefs";
import styles from "./Avatar.module.scss";

const cn = getClassName(styles);

/**
 * Two letters from a name, the way the project list already does it.
 *
 * One word gives its first two letters, two words give their initials. Never
 * three: past two, a monogram stops being read and starts being deciphered.
 */
function initials(name: string): string {
  const parts = name.split(/[\s\-_.]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/**
 * A stable hue from the name, so two people are told apart without reading.
 *
 * The same derivation as a domain's colour: nothing to configure, nothing to
 * keep in step, and the same name always comes back the same colour.
 */
function hue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/**
 * The face of whoever is using the tool.
 *
 * A picture when there is one, a monogram otherwise — and the monogram is a
 * **fallback, not an absence**: it is complete, coloured, and nobody needs to
 * go and fix anything. Choosing a photograph is an improvement, never a
 * repair.
 */
export default function Avatar({ size = 22 }: { size?: number }) {
  const src = useAvatar();
  const name = usePrefs()[NAME] ?? "";

  // Undefined means the picture hasn't been read yet. Drawing initials now
  // would show them for a tenth of a second and then swap — a flicker on
  // every single message.
  if (src === undefined) {
    return <span {...cn("Avatar", "hole")} style={{ width: size, height: size }} />;
  }

  if (src) {
    return (
      <img
        {...cn("Avatar")}
        src={src}
        alt=""
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <span
      {...cn("Avatar", "mono")}
      style={{
        width: size,
        height: size,
        // Same trick as the domain chips: the hue is inline, the rest is a
        // token, so the monogram follows the theme on its own.
        "--h": hue(name),
        fontSize: Math.round(size * 0.42),
      } as React.CSSProperties}
    >
      {initials(name)}
    </span>
  );
}
