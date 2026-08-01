import { useState } from "react";
import getClassName from "../lib/classname";
import Modal from "./Modal";
import type { Service } from "./Services";
import styles from "./ServiceEdit.module.scss";

const cn = getClassName(styles);

const KINDS: [Service["kind"], string, string][] = [
  ["service", "Dev", "tourne jusqu'à ce qu'on l'arrête — réussit quand son port répond"],
  ["build", "Build", "finit en laissant un artefact qu'on utilise ensuite"],
  ["check", "Check", "finit en ne laissant qu'un verdict — tests, typecheck, lint"],
];

/** `Build Rust` → `build-rust`. Un identifiant se dérive, il ne se saisit pas. */
const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "service";

/**
 * Éditer une chose lançable.
 *
 * Il n'y avait aucun moyen d'en écrire une à la main : tout venait de l'analyse,
 * et corriger une commande demandait d'ouvrir `services.json` dans un éditeur.
 * Or `kind` et `locks` sont précisément des choses que l'analyse ne peut que
 * **proposer** — le §1 dit que c'est l'humain qui promeut, encore faut-il qu'il
 * puisse corriger.
 *
 * **L'identifiant ne s'édite pas.** C'est lui qui relie une définition à ce qui
 * tourne, à ses logs et à son état ; le changer sous un processus vivant
 * l'orphelinerait. Il se dérive du nom à la création, et ne bouge plus.
 */
export default function ServiceEdit({
  service,
  taken,
  onSave,
  onClose,
}: {
  /** `null` pour une création. */
  service: Service | null;
  /** Les identifiants déjà pris, pour ne pas en fabriquer un doublon. */
  taken: string[];
  onSave: (s: Service) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Service>(
    service ?? {
      id: "",
      name: "",
      dir: "",
      command: "",
      port: null,
      description: "",
      kind: "service",
      locks: [],
    }
  );

  const set = <K extends keyof Service>(k: K, v: Service[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));

  // Créer, dupliquer et éditer sont le même formulaire ; seule l'absence
  // d'identifiant dit qu'on fabrique quelque chose de neuf.
  const creating = !service?.id;
  const ready = draft.name.trim() !== "" && draft.command.trim() !== "";

  const save = () => {
    if (!ready) return;
    let id = draft.id;
    if (!id) {
      id = slug(draft.name);
      // Un identifiant en double écraserait silencieusement l'autre.
      let n = 2;
      while (taken.includes(id)) id = `${slug(draft.name)}-${n++}`;
    }
    onSave({
      ...draft,
      id,
      name: draft.name.trim(),
      command: draft.command.trim(),
      dir: draft.dir.trim(),
      // Un port n'a de sens que pour ce qui tourne. Le garder sur un build
      // ferait sonder une adresse que personne n'écoutera jamais.
      port: draft.kind === "service" ? draft.port : null,
      locks: draft.locks.map((l) => l.trim()).filter(Boolean),
    });
    onClose();
  };

  return (
    <Modal
      title={creating ? "Nouveau service" : draft.name || "Service"}
      subtitle="Rien ne part tant que tu n'as pas enregistré."
      onClose={onClose}
    >
      <div {...cn("ServiceEdit")}>
        <label {...cn("field")}>
          <span>Nom</span>
          <input
            value={draft.name}
            placeholder="Site vitrine"
            onChange={(e) => set("name", e.target.value)}
          />
        </label>

        {/* La nature d'abord : elle change ce que « réussir » veut dire, donc
            elle change le sens de tout ce qui suit. */}
        <div {...cn("field")}>
          <span>Nature</span>
          <div {...cn("kinds")}>
            {KINDS.map(([k, label, hint]) => (
              <button
                key={k}
                {...cn("kind", { on: draft.kind === k })}
                title={hint}
                onClick={() => set("kind", k)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <p {...cn("hint")}>{KINDS.find(([k]) => k === draft.kind)?.[2]}</p>

        <label {...cn("field")}>
          <span>Commande</span>
          <input
            value={draft.command}
            placeholder="pnpm dev"
            spellCheck={false}
            onChange={(e) => set("command", e.target.value)}
          />
        </label>

        <label {...cn("field")}>
          <span>Dossier</span>
          <input
            value={draft.dir}
            placeholder="vide pour la racine du projet"
            spellCheck={false}
            onChange={(e) => set("dir", e.target.value)}
          />
        </label>

        {/* Pas de port sur ce qui ne tourne pas : le champ disparaît plutôt
            que de proposer une saisie sans effet. */}
        {draft.kind === "service" && (
          <label {...cn("field")}>
            <span>Port</span>
            <input
              value={draft.port ?? ""}
              inputMode="numeric"
              placeholder="laisser vide : on le lit au démarrage"
              onChange={(e) => {
                const n = Number(e.target.value.replace(/\D/g, ""));
                set("port", n > 0 ? n : null);
              }}
            />
          </label>
        )}

        <label {...cn("field")}>
          <span>Verrous</span>
          <input
            value={draft.locks.join(", ")}
            placeholder="target, node_modules:app"
            spellCheck={false}
            onChange={(e) => set("locks", e.target.value.split(","))}
          />
        </label>
        <p {...cn("hint")}>
          Des noms libres. Deux choses qui en partagent un ne tourneront jamais
          en même temps — <b>n'en mets que si le conflit est réel</b>, sinon tu
          sérialises du travail qui pouvait aller en parallèle.
        </p>

        <label {...cn("field")}>
          <span>Description</span>
          <input
            value={draft.description}
            placeholder="une phrase, facultatif"
            onChange={(e) => set("description", e.target.value)}
          />
        </label>

        {!creating && (
          <p {...cn("hint")}>
            Un service qui tourne garde sa commande jusqu'à son prochain
            lancement.
          </p>
        )}

        <div {...cn("actions")}>
          <button {...cn(":btn", ":ghost")} onClick={onClose}>
            Annuler
          </button>
          <button {...cn(":btn")} disabled={!ready} onClick={save}>
            Enregistrer
          </button>
        </div>
      </div>
    </Modal>
  );
}
