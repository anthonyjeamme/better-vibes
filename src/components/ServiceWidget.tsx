import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Globe } from "lucide-react";
import getClassName from "../lib/classname";
import StatusDot, { statusLabel, type Status } from "./StatusDot";
import styles from "./ServiceWidget.module.scss";

const cn = getClassName(styles);

interface Service {
  id: string;
  name: string;
  dir: string;
  command: string;
  port: number | null;
  description: string;
}

interface StatusRow {
  id: string;
  running: boolean;
  ready: boolean | null;
  lastExit: number | null;
}

function toStatus(row: StatusRow | undefined): Status {
  if (!row) return "off";
  if (row.running) return row.ready === false ? "wait" : "on";
  return row.lastExit ? "err" : "off";
}

/**
 * Widget vivant d'un service, affiché dans la conversation quand l'agent agit
 * dessus.
 *
 * Le modèle produit des données, le client produit l'affichage : plutôt qu'une
 * ligne « outil exécuté » à déchiffrer, on montre l'état réel, et il évolue
 * sous les yeux — démarrage qui pulse, puis vert.
 */
export default function ServiceWidget({
  projectId,
  serviceId,
}: {
  projectId: string;
  serviceId: string;
}) {
  const [service, setService] = useState<Service | null>(null);
  const [row, setRow] = useState<StatusRow | undefined>();

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;

    const tick = async () => {
      try {
        const list = await invoke<Service[]>("services_read", { projectId });
        const found = list.find((s) => s.id === serviceId);
        if (!alive) return;
        setService(found ?? null);
        if (!found) return;

        const status = await invoke<StatusRow[]>("services_status", {
          projectId,
          services: list,
        });
        if (!alive) return;
        setRow(status.find((s) => s.id === serviceId));
      } catch {
        // Un widget muet vaut mieux qu'un widget qui hurle.
      }
    };

    void tick();
    timer = window.setInterval(tick, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [projectId, serviceId]);

  if (!service) return null;
  const status = toStatus(row);

  return (
    <div {...cn("ServiceWidget")}>
      <StatusDot status={status} />
      <span {...cn("name")}>{service.name}</span>
      <span {...cn("state", { status })}>{statusLabel(status)}</span>

      {service.port && (
        <>
          <span {...cn(":pill", ":port")}>:{service.port}</span>
          {status === "on" && (
            <button
              {...cn(":icon")}
              title={`Ouvrir localhost:${service.port}`}
              onClick={() =>
                void invoke("open_preview", {
                  url: `http://localhost:${service.port}`,
                  title: service.name,
                  projectId,
                })
              }
            >
              <Globe size={13} strokeWidth={1.75} />
            </button>
          )}
        </>
      )}
    </div>
  );
}
