import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Brain, ChevronRight } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import { useAcpStream } from "../store/acpStream";
import styles from "./Technique.module.scss";

const cn = getClassName(styles);

interface Domain {
  id: string;
  name: string;
  paths: string[];
  note: string;
  budget: number;
  memory: string;
  size: number;
}

/**
 * What the tool knows, made visible.
 *
 * Two very different things, and the distinction is the heart of the model:
 *
 *   - **memory**: what stays true, written by hand, bounded, injected;
 *   - the **situation**: what is true now, derived, never stored.
 *
 * The situation block shown here is **exactly** the one that will go out at
 * the head of a turn. So this panel is as much a tool for tuning the briefing
 * as it is a dashboard.
 */
export default function Technique({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  const s = useAcpStream();
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [situation, setSituation] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    void invoke<Domain[]>("domains_read", { projectId })
      .then(setDomains)
      .catch(() => setDomains([]));
    // Hors de tout onglet : le bloc du projet, sans le cap d'un fil — il n'y en
    // a pas ici, et en montrer un serait montrer celui de quelqu'un d'autre.
    void invoke<string>("situation", { projectId, conversation: null })
      .then(setSituation)
      .catch(() => {});
  }, [projectId]);

  return (
    <Modal
      title={t("technique.title")}
      subtitle={t("technique.subtitle")}
      onClose={onClose}
    >
      <div {...cn("Technique")}>
        <section>
          <h3 {...cn("section")}>
            <Activity size={12} strokeWidth={1.75} />
            {t("technique.situation")}
          </h3>
          <p {...cn("hint")}>
            {t("technique.situationHint")}
          </p>
          <pre {...cn("situation")}>{situation || "…"}</pre>
        </section>

        <section>
          <h3 {...cn("section")}>
            <Brain size={12} strokeWidth={1.75} />
            {t("technique.memories")}
          </h3>

          {domains === null && <p {...cn("hint")}>{t("technique.reading")}</p>}

          {domains?.length === 0 && (
            <p {...cn("hint")}>{t("technique.noDomains")}</p>
          )}

          {domains?.map((d) => {
            const pct = Math.round((d.size / d.budget) * 100);
            return (
              <div key={d.id} {...cn("domain")}>
                <button
                  {...cn("head")}
                  onClick={() => setOpen(open === d.id ? null : d.id)}
                >
                  <ChevronRight
                    size={12}
                    strokeWidth={2}
                    {...cn("chevron", { open: open === d.id })}
                  />
                  <span {...cn("name")}>{d.name}</span>
                  <span {...cn("usage", { over: pct > 90 })}>
                    {d.size} / {d.budget}
                  </span>
                </button>

                <div {...cn("gauge")}>
                  <span
                    {...cn("fill", { over: pct > 90 })}
                    style={{ width: `${Math.min(100, pct)}%` }}
                  />
                </div>

                {open === d.id && (
                  <>
                    <div {...cn("paths")}>
                      {d.paths.map((p) => (
                        <span key={p} {...cn(":pill")}>
                          {p}
                        </span>
                      ))}
                    </div>
                    <pre {...cn("memory")}>
                      {d.memory || t("technique.noMemory")}
                    </pre>
                  </>
                )}
              </div>
            );
          })}
        </section>

        <section>
          <h3 {...cn("section")}>{t("technique.agent")}</h3>
          <div {...cn("rows")}>
            <div>
              <span>state</span>
              <span>{s.status}</span>
            </div>
            {s.usage.size ? (
              <div>
                <span>contexte</span>
                <span>
                  {Math.round((s.usage.used ?? 0) / 1000)}k /{" "}
                  {Math.round(s.usage.size / 1000)}k
                </span>
              </div>
            ) : null}
            {s.usage.cacheRead ? (
              <div>
                <span>lu en cache</span>
                <span>{Math.round(s.usage.cacheRead / 1000)}k</span>
              </div>
            ) : null}
            <div>
              <span>transcript kept</span>
              <span>{s.entries.length} entrées</span>
            </div>
            <div>
              <span>session</span>
              <span>{s.resumed ? "reprise" : "nouvelle"}</span>
            </div>
          </div>
        </section>
      </div>
    </Modal>
  );
}
