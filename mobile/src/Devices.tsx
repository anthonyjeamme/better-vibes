import { useEffect, useState } from "react";
import { Smartphone } from "lucide-react";
import { supabase } from "./supabase";
import { deviceKey } from "./direct";

interface Device {
  id: string;
  name: string;
  created_at: string;
  revoked_at: string | null;
}

/**
 * **Mes appareils** : les clés qui parlent en direct aux postes en mon nom
 * (`direct.ts`, `supabase/devices.sql`). Un téléphone perdu se révoque ici :
 * les postes l'apprennent à leur relecture suivante, une minute au plus.
 */
export function Devices() {
  const [list, setList] = useState<Device[] | null>(null);
  const [mine, setMine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const r = await supabase
      .from("device_keys")
      .select("id,name,created_at,revoked_at")
      .order("created_at", { ascending: false });
    if (r.error) setError(r.error.message);
    else setList((r.data ?? []) as Device[]);
  };
  useEffect(() => {
    void load();
    void deviceKey().then((k) => setMine(k?.id ?? null));
  }, []);

  const revoke = async (d: Device) => {
    if (!window.confirm(`Révoquer « ${d.name || "appareil"} » ? Il ne pourra plus parler aux postes en direct.`)) return;
    const r = await supabase.rpc("revoke_device", { device: d.id });
    if (r.error) setError(r.error.message);
    await load();
  };

  if (error) return <p className="error">{error}</p>;
  if (!list) return null;
  const live = list.filter((d) => !d.revoked_at);
  return (
    <section className="card list">
      {live.length === 0 && <p className="none">Aucun appareil.</p>}
      {live.map((d) => (
        <div key={d.id} className="row">
          <span className="lead">
            <Smartphone size={14} strokeWidth={1.75} />
          </span>
          <span className="row-title">
            {d.name || "Appareil"}
            {d.id === mine && " (celui-ci)"}
          </span>
          <button className="link" onClick={() => void revoke(d)}>
            Révoquer
          </button>
        </div>
      ))}
    </section>
  );
}
