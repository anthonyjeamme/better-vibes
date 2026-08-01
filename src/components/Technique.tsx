import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Brain, ChevronRight } from "lucide-react";
import getClassName from "../lib/classname";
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
 * Ce que l'outil sait, rendu visible.
 *
 * Deux choses très différentes, et la distinction est le cœur du modèle :
 *
 *   - la **mémoire** : ce qui reste vrai, écrit à la main, borné, injecté ;
 *   - la **situation** : ce qui est vrai maintenant, dérivé, jamais stocké.
 *
 * Le bloc de situation affiché ici est **exactement** celui qui partira en tête
 * de tour. Ce panneau est donc autant un outil de mise au point du briefing
 * qu'un tableau de bord.
 */
export default function Technique({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const s = useAcpStream();
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [situation, setSituation] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    void invoke<Domain[]>("domains_read", { projectId })
      .then(setDomains)
      .catch(() => setDomains([]));
    void invoke<string>("situation", { projectId })
      .then(setSituation)
      .catch(() => {});
  }, [projectId]);

  return (
    <Modal
      title="Technique"
      subtitle="What the tool knows, and what it would tell an agent right now."
      onClose={onClose}
    >
      <div {...cn("Technique")}>
        <section>
          <h3 {...cn("section")}>
            <Activity size={12} strokeWidth={1.75} />
            Situation
          </h3>
          <p {...cn("hint")}>
            Dérivée à l'instant, jamais stockée. C'est le texte qui sera injecté
            en tête de tour.
          </p>
          <pre {...cn("situation")}>{situation || "…"}</pre>
        </section>

        <section>
          <h3 {...cn("section")}>
            <Brain size={12} strokeWidth={1.75} />
            Memories
          </h3>

          {domains === null && <p {...cn("hint")}>Reading…</p>}

          {domains?.length === 0 && (
            <p {...cn("hint")}>
              Aucun domaine déclaré. Ce n'est pas un manque : un domaine se
              gagne, quand plusieurs tâches se pressent au même endroit.
            </p>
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
                      {d.memory || "No memory written for this domain."}
                    </pre>
                  </>
                )}
              </div>
            );
          })}
        </section>

        <section>
          <h3 {...cn("section")}>Agent</h3>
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
            {s.usage.cachedRead ? (
              <div>
                <span>lu en cache</span>
                <span>{Math.round(s.usage.cachedRead / 1000)}k</span>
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
