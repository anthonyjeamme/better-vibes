import { useState } from "react";
import { Rocket } from "lucide-react";
import Modal from "./Modal";
import getClassName from "../lib/classname";
import { setLocale, useLocale, useT, type Locale } from "../i18n";
import { NAME, PROFILE, prefs, usePrefs, type Profile } from "../store/prefs";
import { TURN_SOUND } from "../store/attention";
import { avatar } from "../store/avatar";
import Avatar from "./Avatar";
import DeployKeys from "./DeployKeys";
import Help from "./Help";
import styles from "./Preferences.module.scss";

const cn = getClassName(styles);

/**
 * Les groupes, dans l'ordre où on les ouvre.
 *
 * Toi d'abord — c'est ce qu'on vient régler la première fois, et le seul
 * groupe qu'on ouvre en sachant déjà ce qu'on cherche. Les déploiements en
 * dernier : on n'y va qu'une fois, le jour où l'on colle une clé.
 */
const TABS = ["you", "deploys"] as const;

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
 *
 * Deux colonnes, comme les réglages du projet, et le meuble est le même
 * (`:settings`) : ce sont les deux écrans où l'on vient régler quelque chose,
 * et celui qui a appris l'un ne doit pas réapprendre l'autre. La pile suffisait
 * à trois sections ; les clés de déploiement en faisaient une quatrième, et
 * elles n'ont rien à voir avec la couleur d'un fil.
 */
export default function Preferences({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const p = usePrefs();
  const profile = (p[PROFILE] as Profile) || "dev";
  const [tab, setTab] = useState<(typeof TABS)[number]>("you");

  return (
    // Pleine hauteur, fixée : changer de groupe ne redimensionne plus la
    // surface. Voir `ProjectSettings`, qui a payé le contraire.
    <Modal
      wide
      fill
      title={t("prefs.title")}
      subtitle={t("prefs.subtitle")}
      onClose={onClose}
    >
      <div {...cn(":settings")}>
        <nav {...cn(":settings-nav")}>
          {TABS.map((x) => (
            <button
              key={x}
              {...cn(":settings-tab", { on: tab === x })}
              onClick={() => setTab(x)}
            >
              {t(`prefs.tab_${x}`)}
            </button>
          ))}
        </nav>

        <div {...cn(":settings-body", "Preferences")}>
          {tab === "you" && (
            <>
              {/* Asked once at the first launch, changed here — a picture and a
                  name are the kind of thing you set again a month later, and
                  editing `prefs.json` by hand shouldn't be the way. */}
              <section>
                <h3 {...cn(":settings-section")}>{t("prefs.you")}</h3>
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

              {/* Le son du « c'est à toi ». Le point sur l'onglet et la barre
                  des tâches restent quoi qu'on choisisse : ils ne dérangent
                  personne d'autre. */}
              <section>
                <h3 {...cn(":settings-section")}>{t("prefs.turnSound")}</h3>
                <div {...cn("segmented")}>
                  {/* Trois crans : tout, seulement quand l'agent attend une
                      réponse (il est bloqué, ça presse), ou rien. */}
                  {(["", "needs", "off"] as const).map((v) => (
                    <button
                      key={v || "on"}
                      {...cn("segment", { on: (p[TURN_SOUND] ?? "") === v })}
                      onClick={() => prefs.write(TURN_SOUND, v)}
                    >
                      {t(
                        v === "off"
                          ? "prefs.soundOff"
                          : v === "needs"
                            ? "prefs.soundNeeds"
                            : "prefs.soundOn"
                      )}
                    </button>
                  ))}
                </div>
              </section>

              {/* It takes effect on the spot, with no restart and no
                  confirmation: at the far end there is only a local write (§7).
                  The theme is the other half of this pair and it isn't here —
                  it lives in the menu, because it's the one you flip rather
                  than set. */}
              <section>
                <h3 {...cn(":settings-section")}>{t("menu.language")}</h3>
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
            </>
          )}

          {tab === "deploys" && (
            <section>
              <h3 {...cn(":settings-section")}>
                <Rocket size={12} strokeWidth={1.75} />
                {t("deploys.title")}
                <Help>{t("prefs.deploysHint")}</Help>
              </h3>
              <DeployKeys />
            </section>
          )}
        </div>
      </div>
    </Modal>
  );
}
