import Modal from "./Modal";
import getClassName from "../lib/classname";
import { setLocale, useLocale, useT, type Locale } from "../i18n";
import { DENSITY, NAME, PROFILE, prefs, usePrefs, type Profile } from "../store/prefs";
import { avatar } from "../store/avatar";
import Avatar from "./Avatar";
import styles from "./Preferences.module.scss";

const cn = getClassName(styles);

/**
 * What belongs to me, not to the project.
 *
 * Kept apart from project settings, and that isn't tidiness: two people open
 * the same repository. A versioned display setting lands in the other's
 * `git status` and overwrites it on every round trip. See `prefs.rs`.
 *
 * The language used to live in the top-left menu, next to the project's
 * screens. That was the wrong place, for a simple reason: the menu answers
 * “what do I open”, and a language answers “how do I read”. Nobody changes it
 * twice — it belongs where you go once, with the rest of what is yours.
 */
export default function Preferences({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const p = usePrefs();
  const quiet = p[DENSITY] === "quiet";
  const profile = (p[PROFILE] as Profile) || "dev";

  return (
    <Modal
      title={t("prefs.title")}
      subtitle={t("prefs.subtitle")}
      onClose={onClose}
    >
      <div {...cn("Preferences")}>
        {/* It takes effect on the spot, with no restart and no confirmation:
            at the far end there is only a local write (§7). The theme is the
            other half of this pair and it isn't here — it lives in the menu,
            because it's the one you flip rather than set. */}
        {/* Asked once at the first launch, changed here — a picture and a name
            are the kind of thing you set again a month later, and editing
            `prefs.json` by hand shouldn't be the way. */}
        <section>
          <h3 {...cn("section")}>{t("prefs.you")}</h3>
          <div {...cn("identity")}>
            <button
              {...cn("pick")}
              onClick={() => void avatar.pick().catch(() => {})}
              title={t("onboarding.pickAvatar")}
            >
              <Avatar size={40} />
            </button>
            <input
              {...cn("name")}
              value={p[NAME] ?? ""}
              placeholder={t("onboarding.namePlaceholder")}
              maxLength={40}
              onChange={(e) => prefs.write(NAME, e.target.value)}
            />
          </div>

          <div {...cn("segmented", "spaced")}>
            {(["dev", "product"] as Profile[]).map((v) => (
              <button
                key={v}
                {...cn("segment", { on: profile === v })}
                onClick={() => prefs.write(PROFILE, v)}
              >
                {t(v === "dev" ? "onboarding.dev" : "onboarding.product")}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3 {...cn("section")}>{t("menu.language")}</h3>
          <div {...cn("segmented")}>
            {(["en", "fr"] as Locale[]).map((l) => (
              <button
                key={l}
                {...cn("segment", { on: locale === l })}
                onClick={() => setLocale(l)}
              >
                {l === "en" ? "English" : "Français"}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3 {...cn("section")}>{t("prefs.conversation")}</h3>
          <p {...cn("hint")}>{t("prefs.conversationHint")}</p>

          <div {...cn("choices")}>
            {[
              { id: "", name: t("prefs.everything"), why: t("prefs.everythingWhy") },
              { id: "quiet", name: t("prefs.quiet"), why: t("prefs.quietWhy") },
            ].map((o) => (
              <button
                key={o.id || "full"}
                {...cn("choice", { on: quiet === (o.id === "quiet") })}
                onClick={() => prefs.write(DENSITY, o.id)}
              >
                <span {...cn("choiceName")}>{o.name}</span>
                <span {...cn("choiceWhy")}>{o.why}</span>
              </button>
            ))}
          </div>
        </section>
      </div>
    </Modal>
  );
}
