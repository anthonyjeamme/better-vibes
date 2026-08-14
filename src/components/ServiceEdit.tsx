import { useState } from "react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import type { Service } from "./Services";
import styles from "./ServiceEdit.module.scss";

const cn = getClassName(styles);

const KINDS: [Service["kind"], string, string][] = [
  ["service", "services.tabDev", "serviceEdit.kindService"],
  ["build", "services.tabBuild", "serviceEdit.kindBuild"],
  ["check", "services.tabCheck", "serviceEdit.kindCheck"],
  ["install", "services.tabInstall", "serviceEdit.kindInstall"],
];

/** `Build Rust` → `build-rust`. An identifier is derived, not typed. */
const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "service";

/**
 * Editing a launchable thing.
 *
 * There was no way to write one by hand: everything came from the analysis, and
 * fixing a command meant opening `services.json` in an editor. Yet `kind` and
 * `locks` are precisely things the analysis can only **propose** — §1 says the
 * human promotes, but they still have to be able to correct.
 *
 * **The identifier isn't editable.** It's what ties a definition to what is
 * running, to its logs and to its state; changing it under a live process would
 * orphan it. It is derived from the name at creation, and never moves again.
 */
export default function ServiceEdit({
  service,
  taken,
  onSave,
  onClose,
}: {
  /** `null` for a creation. */
  service: Service | null;
  /** The identifiers already taken, so we don't make a duplicate. */
  taken: string[];
  onSave: (s: Service) => void;
  onClose: () => void;
}) {
  const t = useT();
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

  // Create, duplicate and edit are the same form; only the absence of an
  // identifier says we're making something new.
  const creating = !service?.id;
  const ready = draft.name.trim() !== "" && draft.command.trim() !== "";

  const save = () => {
    if (!ready) return;
    let id = draft.id;
    if (!id) {
      id = slug(draft.name);
      // A duplicate identifier would silently overwrite the other.
      let n = 2;
      while (taken.includes(id)) id = `${slug(draft.name)}-${n++}`;
    }
    onSave({
      ...draft,
      id,
      name: draft.name.trim(),
      command: draft.command.trim(),
      dir: draft.dir.trim(),
      // A port only means something for what runs. Keeping it on a build would
      // probe an address nobody will ever listen on.
      port: draft.kind === "service" ? draft.port : null,
      locks: draft.locks.map((l) => l.trim()).filter(Boolean),
    });
    onClose();
  };

  return (
    <Modal
      title={creating ? t("serviceEdit.newTitle") : draft.name || t("services.title")}
      subtitle={t("serviceEdit.subtitle")}
      onClose={onClose}
    >
      <div {...cn("ServiceEdit")}>
        <label {...cn("field")}>
          <span>{t("serviceEdit.name")}</span>
          <input
            value={draft.name}
            placeholder={t("serviceEdit.nameHint")}
            onChange={(e) => set("name", e.target.value)}
          />
        </label>

        {/* The nature first: it changes what “succeeding” means, so it changes
            the meaning of everything that follows. */}
        <div {...cn("field")}>
          <span>{t("serviceEdit.kind")}</span>
          <div {...cn("kinds")}>
            {KINDS.map(([k, label, hint]) => (
              <button
                key={k}
                {...cn("kind", { on: draft.kind === k })}
                title={t(hint)}
                onClick={() => set("kind", k)}
              >
                {t(label)}
              </button>
            ))}
          </div>
        </div>
        <p {...cn("hint")}>{t(KINDS.find(([k]) => k === draft.kind)?.[2] ?? "")}</p>

        <label {...cn("field")}>
          <span>{t("serviceEdit.command")}</span>
          <input
            value={draft.command}
            placeholder="pnpm dev"
            spellCheck={false}
            onChange={(e) => set("command", e.target.value)}
          />
        </label>

        <label {...cn("field")}>
          <span>{t("serviceEdit.folder")}</span>
          <input
            value={draft.dir}
            placeholder={t("serviceEdit.folderHint")}
            spellCheck={false}
            onChange={(e) => set("dir", e.target.value)}
          />
        </label>

        {/* No port on what doesn't run: the field disappears rather than offer
            an entry with no effect. */}
        {draft.kind === "service" && (
          <label {...cn("field")}>
            <span>{t("serviceEdit.port")}</span>
            <input
              value={draft.port ?? ""}
              inputMode="numeric"
              placeholder={t("serviceEdit.portHint")}
              onChange={(e) => {
                const n = Number(e.target.value.replace(/\D/g, ""));
                set("port", n > 0 ? n : null);
              }}
            />
          </label>
        )}

        <label {...cn("field")}>
          <span>{t("serviceEdit.locks")}</span>
          <input
            value={draft.locks.join(", ")}
            placeholder="target, node_modules:app"
            spellCheck={false}
            onChange={(e) => set("locks", e.target.value.split(","))}
          />
        </label>
        <p {...cn("hint")}>{t("serviceEdit.locksHint")}</p>

        <label {...cn("field")}>
          <span>{t("serviceEdit.description")}</span>
          <input
            value={draft.description}
            placeholder={t("serviceEdit.descriptionHint")}
            onChange={(e) => set("description", e.target.value)}
          />
        </label>

        {!creating && (
          <p {...cn("hint")}>{t("serviceEdit.runningHint")}</p>
        )}

        <div {...cn("actions")}>
          <button {...cn(":btn", ":ghost")} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button {...cn(":btn")} disabled={!ready} onClick={save}>
            {t("common.save")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
