import { useState } from "react";
import { Gauge, RotateCw } from "lucide-react";
import getClassName from "../lib/classname";
import { limitName, readPlan, until, usePlan } from "../store/plan";
import styles from "./Quota.module.scss";

const cn = getClassName(styles);

/**
 * Ce qu'il reste du forfait, sous les yeux.
 *
 * **C'est de la situation, pas de la mesure.** Le coût de ce qu'on a dépensé
 * reste dans sa modale — affiché en permanence il deviendrait un score, ce que
 * la charte §4 refuse. Ce qui est ici répond à une autre question, et à une
 * question qu'on se pose vraiment en travaillant : *est-ce que je peux
 * continuer ?* Au même titre que « l'API est arrêtée » ou « le port est pris »,
 * c'est un état du monde, et sa place est à côté d'eux (§3).
 *
 * Discret par construction : trois lignes fines, aucune alerte, aucune couleur
 * tant que le service ne dit pas lui-même qu'il y a matière. Un panneau qui
 * s'agite tous les jours apprend à être ignoré.
 *
 * **S'il n'y a rien de sûr à dire, il ne s'affiche pas du tout.** Pas de cadre
 * vide, pas de message d'échec : un panneau permanent qui se plaint est du
 * bruit, et l'explication est dans la modale pour qui va la chercher.
 *
 * **La relecture est manuelle, et c'est provisoire.** Rien ne rafraîchit tout
 * seul : ouvrir la fenêtre, changer de mode, ouvrir la modale — sinon la valeur
 * reste celle du dernier coup d'œil. Le bouton est le raccourci en attendant
 * les vrais déclencheurs, qui ne seront pas une minuterie : la fin d'un tour
 * d'agent (le seul moment où le quota bouge vraiment) et le retour du focus sur
 * la fenêtre (le seuil de reprise, §4).
 */
export default function Quota() {
  const plan = usePlan();
  const [busy, setBusy] = useState(false);

  if (!plan || plan.limits.length === 0) return null;

  // Un geste qui interroge le réseau **peut** échouer d'une façon qui nous
  // regarde : son attente se montre, contrairement aux gestes qui ne font
  // qu'écrire un fichier (§7).
  const refresh = () => {
    setBusy(true);
    void readPlan(true).finally(() => setBusy(false));
  };

  return (
    <div {...cn(":panel", "Quota")}>
      <div {...cn(":panel-title")}>
        <Gauge size={12} strokeWidth={1.75} />
        Forfait
        {plan.tier && <span {...cn("tier")}>{plan.tier}</span>}
        <button
          {...cn(":icon", "refresh")}
          title="Relire le forfait"
          aria-label="Relire le forfait"
          disabled={busy}
          onClick={refresh}
        >
          <RotateCw size={11} strokeWidth={2} {...cn("spin", { busy })} />
        </button>
      </div>

      {plan.limits.map((l) => {
        const warn = l.severity !== "normal";
        return (
          <div
            key={l.kind + (l.scope ?? "")}
            {...cn("row")}
            // L'échéance ne prend pas de place : elle est là pour qui la
            // cherche, elle n'a pas à occuper une ligne en permanence.
            title={`${limitName(l)} — réinitialisation ${until(l.resetsAt)}`}
          >
            <span {...cn("label")}>{limitName(l, true)}</span>
            <span {...cn("bar")}>
              <span
                {...cn("fill", { warn })}
                style={{ width: `${Math.min(100, l.percent)}%` }}
              />
            </span>
            <span {...cn("pct", { warn })}>{l.percent} %</span>
          </div>
        );
      })}
    </div>
  );
}
