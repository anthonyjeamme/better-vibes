import { useEffect, useState } from "react";
import {
  supabase,
  type Ask,
  type Conversation,
  type Machine,
  type RemoteProject,
} from "./supabase";

export interface Data {
  machines: Machine[];
  projects: RemoteProject[];
  conversations: Conversation[];
  asks: Ask[];
}

const TABLES = ["machines", "projects", "conversations", "asks"] as const;

/**
 * Tout ce que le compte voit, tenu à jour.
 *
 * Tout d'un bloc plutôt qu'écran par écran : c'est petit — quelques postes,
 * quelques projets, leurs fils — et un seul abonnement suffit alors pour que
 * chaque écran dise vrai.
 */
export function useData(): { data: Data | null; error: string | null; now: number } {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const [m, p, c, a] = await Promise.all([
        supabase.from("machines").select("id,name,last_seen").order("name"),
        supabase.from("projects").select("id,machine_id,local_id,name").order("name"),
        supabase
          .from("conversations")
          .select("id,project_id,title,state,last_reply,updated_at")
          .order("updated_at", { ascending: false }),
        supabase
          .from("asks")
          .select("id,conversation_id,question,options,answer")
          .order("created_at"),
      ]);
      if (!alive) return;
      const failed = m.error ?? p.error ?? c.error ?? a.error;
      if (failed) {
        setError(failed.message);
        return;
      }
      setError(null);
      setData({
        machines: m.data ?? [],
        projects: p.data ?? [],
        conversations: (c.data ?? []) as Conversation[],
        asks: (a.data ?? []) as Ask[],
      });
      setNow(Date.now());
    };
    void load();

    // Le direct : n'importe quel changement relit tout. À cette taille, c'est
    // plus sûr que de rapiécer l'état ligne par ligne.
    let channel = supabase.channel("data");
    for (const table of TABLES) {
      channel = channel.on("postgres_changes", { event: "*", schema: "public", table }, () =>
        void load()
      );
    }
    channel.subscribe();

    // « En ligne » dépend de l'heure qu'il est, pas seulement des données.
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    // Revenir sur l'appli après l'avoir quittée : le direct a pu se couper.
    const back = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", back);

    return () => {
      alive = false;
      void supabase.removeChannel(channel);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  return { data, error, now };
}

/** Répond à une permission. Le poste l'applique, puis efface la ligne. */
export async function answer(ask: Ask, optionId: string): Promise<string | null> {
  const { error } = await supabase
    .from("asks")
    .update({ answer: optionId, answered_at: new Date().toISOString() })
    .eq("id", ask.id);
  return error?.message ?? null;
}
