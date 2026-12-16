import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, Check, Image, RotateCcw, X } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { avatar } from "../store/avatar";
import { NAME, PROFILE, prefs, type Profile } from "../store/prefs";
import Avatar from "./Avatar";
import logo from "../assets/logo.svg";
import styles from "./Onboarding.module.scss";

const cn = getClassName(styles);

import ProviderChecks from "./ProviderChecks";
import type { About, Requirement } from "../lib/about";

/**
 * The first launch, and the only one.
 *
 * Two questions, in the order they matter: **can this thing work here**, and
 * **who is using it**. Nothing else — no tour, no sample project, no “you can
 * also…”. The list of projects is one screen away and explains itself.
 *
 * **One agent is enough.** Claude Code, Codex, or both: each shows whether it
 * is installed and signed in, with what to do when it isn't. The first step
 * only holds when **none** can work — a workshop with no agent at all is not
 * a bad afternoon but an empty room, and saying so up front beats a first
 * conversation that never answers.
 *
 * It shows when there is no name, which makes it self-repairing: clear the
 * name in `prefs.json` and it comes back, and nothing else has to remember
 * whether it has run.
 */
export default function Onboarding() {
  const t = useT();
  const [step, setStep] = useState<"checks" | "you">("checks");
  const [about, setAbout] = useState<About | null>(null);
  const [name, setName] = useState("");
  const [profile, setProfile] = useState<Profile>("dev");

  const look = () => {
    setAbout(null);
    void invoke<About>("about").then(setAbout).catch(() => {});
  };
  useEffect(look, []);

  /**
   * Writing the name **is** the way out.
   *
   * There is no “done” callback and no second flag: the screen shows because
   * there is no name, so it stops showing the moment there is one. One fact,
   * one place — nothing that can end up saying the opposite of the file.
   */
  const finish = () => {
    prefs.write(PROFILE, profile);
    prefs.write(NAME, name.trim());
  };

  return (
    <div {...cn("Onboarding")}>
      <div {...cn("card")}>
        {/* La même marque qu'à l'accueil, au même dessin : c'est le premier
            écran, et le seul endroit où l'on n'a encore rien reconnu. */}
        <div {...cn("brand")}>
          <img {...cn("logo")} src={logo} alt="" />
          <span {...cn("wordmark")}>Better Vibes</span>
        </div>

        {step === "checks" ? (
          <>
            <h1 {...cn("title")}>{t("onboarding.hello")}</h1>
            <p {...cn("lead")}>{t("onboarding.checksLead")}</p>

            <div {...cn("checks")}>
              {about ? (
                <ProviderChecks
                  about={about}
                  line={(name, req) => <Line key={name} name={name} req={req} />}
                  onChange={look}
                />
              ) : (
                <p {...cn("hint")}>{t("about.checking")}</p>
              )}
            </div>

            {about && !about.usable && <p {...cn("hint")}>{t("onboarding.needOne")}</p>}

            <div {...cn("actions")}>
              <button {...cn(":btn", ":ghost")} onClick={look}>
                <RotateCcw size={13} strokeWidth={1.75} />
                {t("onboarding.recheck")}
              </button>
              <button
                {...cn(":btn", ":primary")}
                disabled={!about?.usable}
                title={about && !about.usable ? t("onboarding.needOne") : undefined}
                onClick={() => setStep("you")}
              >
                {t("onboarding.next")}
                <ArrowRight size={14} strokeWidth={1.75} />
              </button>
            </div>
          </>
        ) : (
          <>
            <h1 {...cn("title")}>{t("onboarding.youTitle")}</h1>
            <p {...cn("lead")}>{t("onboarding.youLead")}</p>

            {/* The picture beside the field it belongs to, and already
                showing: the monogram is what you get if you choose nothing,
                so it's what you should see while deciding. */}
            <div {...cn("identity")}>
              <button
                {...cn("pick")}
                onClick={() => void avatar.pick().catch(() => {})}
                title={t("onboarding.pickAvatar")}
              >
                <Avatar size={56} />
                <span {...cn("pickHint")}>
                  <Image size={12} strokeWidth={1.75} />
                </span>
              </button>

              <input
                {...cn("name")}
                value={name}
                placeholder={t("onboarding.namePlaceholder")}
                autoFocus
                maxLength={40}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && name.trim()) finish();
                }}
              />
            </div>

            <h2 {...cn("section")}>{t("onboarding.profile")}</h2>
            <p {...cn("hint")}>{t("onboarding.profileHint")}</p>
            <div {...cn("choices")}>
              {(["dev", "product"] as Profile[]).map((p) => (
                <button
                  key={p}
                  {...cn("choice", { on: profile === p })}
                  onClick={() => setProfile(p)}
                >
                  {t(p === "dev" ? "onboarding.dev" : "onboarding.product")}
                </button>
              ))}
            </div>

            <div {...cn("actions")}>
              <button
                {...cn(":btn", ":ghost")}
                onClick={() => setStep("checks")}
              >
                {t("onboarding.back")}
              </button>
              <button
                {...cn(":btn", ":primary")}
                disabled={!name.trim()}
                onClick={finish}
              >
                {t("onboarding.start")}
                <ArrowRight size={14} strokeWidth={1.75} />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** One prerequisite: found or not, where, and what to do when it isn't. */
function Line({ name, req }: { name: string; req: Requirement }) {
  return (
    <div {...cn("req", { bad: !req.ok })}>
      <span {...cn("mark")}>
        {req.ok ? (
          <Check size={12} strokeWidth={2.5} />
        ) : (
          <X size={12} strokeWidth={2.5} />
        )}
      </span>
      <span {...cn("reqName")}>{name}</span>
      <span {...cn("reqDetail")}>{req.detail}</span>
      {!req.ok && <p {...cn("fix")}>{req.fix}</p>}
    </div>
  );
}
