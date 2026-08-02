import Modal from "./Modal";
import getClassName from "../lib/classname";
import { DENSITY, prefs, usePrefs } from "../store/prefs";
import styles from "./Preferences.module.scss";

const cn = getClassName(styles);

/**
 * Ce qui m'appartient, à moi et pas au projet.
 *
 * Séparé des réglages de projet, et ce n'est pas un rangement : deux personnes
 * ouvrent le même dépôt. Un réglage d'affichage versionné arrive dans le
 * `git status` de l'autre et l'écrase à chaque aller-retour. Voir `prefs.rs`.
 */
export default function Preferences({ onClose }: { onClose: () => void }) {
  const p = usePrefs();
  const quiet = p[DENSITY] === "quiet";

  return (
    <Modal
      title="Preferences"
      subtitle="Yours, on this machine. Never versioned with the project."
      onClose={onClose}
    >
      <div {...cn("Preferences")}>
        <section>
          <h3 {...cn("section")}>Conversation</h3>
          <p {...cn("hint")}>
            Ce que l'on montre pendant qu'un agent travaille. En mode calme, la
            mécanique — appels d'outils, réflexions intermédiaires — se réduit à
            une ligne vivante, et il ne reste ensuite que ce qui se relit : ce
            qui a été dit, et ce qui a changé. Rien n'est perdu, tout se déplie
            d'un clic.
          </p>

          <div {...cn("choices")}>
            {[
              {
                id: "",
                name: "Everything",
                why: "Les outils et les réflexions, dépliables. Pour qui lit le code.",
              },
              {
                id: "quiet",
                name: "Quiet",
                why: "Une ligne pendant, le résultat après. Pour qui regarde le produit.",
              },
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
