import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ShieldCheck, TriangleAlert } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import styles from "./Trust.module.scss";

const cn = getClassName(styles);

/** Les deux réponses, telles que les réglages du projet les écrivent (`trust.rs`). */
export const GRANT = "grant";
export const ASK = "ask";

/** Les fournisseurs, chacun avec sa propre réponse. */
export const PROVIDERS = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
] as const;

/**
 * La question qu'on pose une fois par projet : **est-ce que l'agent demande ?**
 *
 * Claude Code s'arrête devant chaque commande et chaque écriture pour réclamer
 * un clic. C'est son réglage d'usine, et il a une bonne raison d'exister — sauf
 * dans un dossier où l'on est venu justement pour le laisser travailler. Le
 * lever se fait dans `.claude/settings.local.json`, un fichier que personne ne
 * pense à écrire à la main avant d'avoir été interrompu vingt fois.
 *
 * **On ne l'écrit pas tout seul.** Donner les pleins pouvoirs à un programme
 * dans un dossier est une décision, et §1 dit qui décide. Alors on demande, une
 * fois, à l'ouverture — et les deux réponses valent réponse.
 *
 * Ce qui n'existe pas ici, volontairement : un « plus tard » et sa mémoire.
 * L'état est le fichier, rien d'autre. Il ne dit rien → on n'a jamais répondu,
 * donc on demande ; il dit quelque chose → on n'y revient pas. Fermer la fenêtre
 * ne répond pas, et la question reviendra à la prochaine ouverture : c'est le
 * même « pas maintenant », sans une deuxième vérité à tenir. Effacer la clé du
 * fichier fait revenir l'écran, comme effacer son nom fait revenir l'accueil.
 */
export default function Trust({ projectId }: { projectId: string }) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setAsking(false);
    setError(null);
    void invoke<Record<string, string>>("trust_read", { projectId })
      // On demande tant que personne n'a répondu pour Claude : c'est la
      // réponse qu'on avait avant que chaque fournisseur ait la sienne.
      .then((m) => setAsking(!m.claude))
      // Un projet qu'on ne sait pas lire n'est pas un projet à qui l'on pose des
      // questions : on se tait, l'atelier s'ouvre.
      .catch(() => {});
  }, [projectId]);

  const answer = async (mode: string) => {
    setBusy(true);
    setError(null);
    try {
      // Une réponse pour le dossier : elle vaut pour tous les fournisseurs, et
      // chacun se règle à part dans les réglages du projet.
      await invoke("trust_set", { projectId, value: mode });
      setAsking(false);
    } catch (e) {
      // Le fichier n'a pas bougé — voir `claude::with_mode`, qui refuse plutôt
      // que d'écraser. On le dit et on laisse la fenêtre ouverte : la réponse
      // n'est pas prise.
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!asking) return null;

  return (
    <Modal
      title={t("trust.title")}
      subtitle={t("trust.subtitle")}
      onClose={() => setAsking(false)}
    >
      <div {...cn("Trust")}>
        <p {...cn("lead")}>{t("trust.lead")}</p>

        {/* Ce que ça coûte, sous ce que ça donne. Une case qu'on coche sans
            savoir ce qu'elle ouvre n'est pas un consentement. */}
        <p {...cn("warn")}>
          <TriangleAlert size={13} strokeWidth={1.75} />
          <span>{t("trust.warn")}</span>
        </p>

        <p {...cn("where")}>
          <code>.better-vibes/settings.json</code>
          <span>{t("trust.where")}</span>
        </p>

        {error && (
          <div {...cn("error")}>
            <TriangleAlert size={13} strokeWidth={1.75} />
            <span>{error}</span>
          </div>
        )}

        {/* Le réglage d'usine à gauche, l'engagement à droite : c'est l'ordre de
            tous les écrans de décision d'ici. */}
        <div {...cn("actions")}>
          <button
            {...cn(":btn", ":ghost")}
            disabled={busy}
            onClick={() => void answer(ASK)}
          >
            {t("trust.keepAsking")}
          </button>
          {/* Aucun des deux boutons ne prend le curseur au départ : la fenêtre
              s'ouvre toute seule à l'ouverture d'un projet, et une Entrée tapée
              pour autre chose donnerait le dossier sans que personne n'ait lu. */}
          <button
            {...cn(":btn", ":primary")}
            disabled={busy}
            onClick={() => void answer(GRANT)}
          >
            <ShieldCheck size={13} strokeWidth={2} />
            {t("trust.grant")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
